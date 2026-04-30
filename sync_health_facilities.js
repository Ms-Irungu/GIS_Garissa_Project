require("dotenv").config();
/**
 * =============================================================================
 * KENYA MASTER HEALTH FACILITY REGISTRY → ARCGIS ENTERPRISE SYNC SCRIPT
 * =============================================================================
 *
 * WHAT THIS SCRIPT DOES (end-to-end):
 * ─────────────────────────────────────
 * STEP 1 — Fetch a list of ALL Garissa County facilities from the KMHFR API
 *           (paginated, 30 records per page, ~284 total facilities)
 *
 * STEP 2 — For each facility ID in that list, fetch the FULL detail record
 *           (coordinates, services, beds, contacts, etc.) from the KMHFR API
 *
 * STEP 3 — Transform each detail record into an ArcGIS Feature (point geometry
 *           + flat attribute table) that the Feature Layer can store
 *
 * STEP 4 — Authenticate against your ArcGIS Enterprise portal using your
 *           username and password to get a short-lived token
 *
 * STEP 5 — Push the features to your ArcGIS Enterprise Feature Layer in
 *           batches of 100 (the safe ArcGIS batch size)
 *
 * REQUIREMENTS:
 * ─────────────
 *   Node.js v18+
 *   npm install axios
 *
 * USAGE:
 * ──────
 *   node sync_health_facilities.js
 *
 * OUTPUT:
 * ───────
 *   - Console progress logs
 *   - garissa_facilities_raw.json   → raw API data (useful for debugging)
 *   - garissa_facilities_failed.json → any facilities that failed (for retry)
 * =============================================================================
 */
 
// =============================================================================
// DEPENDENCIES
// =============================================================================

import fs from 'fs';
import axios from 'axios';

// =============================================================================
//  CONFIGURATION — Edit these values before running
// =============================================================================
 
const CONFIG = {
 
  // ── KMHFR API ──────────────────────────────────────────────────────────────
  // This is the public REST API behind the Kenya Master Health Facility Registry
  // website. No login is needed — it is an open API.
  KMHFR_BASE_URL: "https://api.kmhfr.health.go.ke/api/facilities/facilities/",
 
  // Garissa County's unique identifier in the KMHFR system.
  // We discovered this UUID from the Network inspector on the KMHFR website.
  GARISSA_COUNTY_ID: "4c6396a2-b23a-436a-a457-50e29a7eec6f",
 
  // These are the summary fields returned on the listing pages (fast, lightweight)
  LISTING_FIELDS: [
    "id", "code", "name", "official_name",
    "facility_type_name", "owner_name", "county_name",
    "sub_county_name", "ward_name", "constituency_name",
    "keph_level_name", "operation_status_name", "facility_type_category"
  ].join(","),
 
  // ── ARCGIS ENTERPRISE ──────────────────────────────────────────────────────
  // Your ArcGIS Enterprise portal base URL (no trailing slash)
  // Example: "https://gis.garissacounty.go.ke/portal"
  ARCGIS_PORTAL_URL: "https://gis.garissa.go.ke/portal/home/",

  // Your ArcGIS Enterprise credentials
  // IMPORTANT: Do NOT commit real passwords to Git. Use environment variables
  // in production: process.env.ARCGIS_USER and process.env.ARCGIS_PASSWORD
  ARCGIS_USERNAME: process.env.ARCGIS_USER || "YOUR_USERNAME_HERE",
  ARCGIS_PASSWORD: process.env.ARCGIS_PASS || "YOUR_PASSWORD_HERE",
 
  // The REST endpoint of the Feature Layer you want to push data into.
  // To find this URL:
  //   1. Open ArcGIS Enterprise portal → Content → Your Feature Layer
  //   2. Click the layer name → scroll to "URL" at the bottom of the item page
  //   3. It will end in /FeatureServer/0  (0 = first layer in the service)
  FEATURE_LAYER_URL: "https://development.esriea.com/server/rest/services/Hosted/Health_Facilities/FeatureServer/0",
 
  // ── PERFORMANCE TUNING ────────────────────────────────────────────────────
  // How many facility DETAIL requests to fire at the same time.
  // 5 is safe. Increase to 10 if you want faster runs (watch for 429 errors).
  CONCURRENCY: 5,
 
  // Milliseconds to wait between batches of detail requests.
  // This prevents overloading the KMHFR API.
  BATCH_DELAY_MS: 600,
 
  // How many features to push to ArcGIS per addFeatures call.
  // 100 is the recommended sweet spot — not too large, not too small.
  ARCGIS_CHUNK_SIZE: 100,
 
  // Where to save raw API data (useful if the ArcGIS push fails and
  // you want to retry without re-fetching from KMHFR)
  RAW_OUTPUT_FILE:    "garissa_facilities_raw.json",
  FAILED_OUTPUT_FILE: "garissa_facilities_failed.json",
};

// =============================================================================
// UTILITY FUNCTIONS
// =============================================================================
 
/**
 * sleep(ms)
 * ─────────
 * Pauses execution for a given number of milliseconds.
 * Used to add polite delays between API calls so we don't get rate-limited.
 *
 * @param {number} ms - milliseconds to wait
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
 
/**
 * postFormData(url, bodyObj, retries)
 * ────────────────────────────────────
 * Sends an HTTP POST request with form-urlencoded body.
 * ArcGIS REST API always expects this format (not JSON) for its POST endpoints.
 *
 * Includes retry logic: if a request fails (network blip, 5xx error), it
 * waits and tries again up to `retries` times with increasing delay.
 *
 * @param {string} url      - full endpoint URL
 * @param {object} bodyObj  - key/value pairs to encode as form fields
 * @param {number} retries  - max retry attempts (default: 3)
 * @returns {Promise<object>} - parsed JSON response from ArcGIS
 */
async function postFormData(url, bodyObj, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(bodyObj).toString(),
      });
 
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
 
      return await res.json();
 
    } catch (err) {
      if (attempt === retries) throw err; // All retries exhausted — bubble up the error
 
      // Log the failure and wait before retrying (exponential backoff: 1s, 2s, 3s)
      console.warn(`  Attempt ${attempt} failed: ${err.message}. Retrying in ${attempt}s…`);
      await sleep(1000 * attempt);
    }
  }
}
 
// =============================================================================
// STEP 1 — FETCH FACILITY LIST FROM KMHFR (ALL PAGES)
// =============================================================================
 
/**
 * fetchAllFacilityIds()
 * ─────────────────────
 * Calls the KMHFR listing endpoint page by page until all facilities
 * for Garissa County are collected.
 *
 * The API returns 30 facilities per page and tells us the total count
 * and the URL of the next page in the response envelope:
 *   { count: 284, next: "...?page=2", results: [...] }
 *
 * We keep fetching until `next` is null (no more pages).
 *
 * @returns {Promise<Array>} - array of lightweight facility objects
 *                            (id, code, name, county, sub-county, etc.)
 */
async function fetchAllFacilityIds() {
  console.log("\n STEP 1 — Fetching facility list from KMHFR...");
 
  const allRecords = [];
  let page = 1;
 
  while (true) {
    console.log(`  Fetching listing page ${page}...`);
 
    const response = await axios.get(CONFIG.KMHFR_BASE_URL, {
      headers: {
        "Accept": "application/json",
        "User-Agent": "Mozilla/5.0 (Garissa County GIS Sync)"
      },
      params: {
        county:   CONFIG.GARISSA_COUNTY_ID,
        fields:   CONFIG.LISTING_FIELDS,
        page:     page,
        format:   "json"
      }
    });
 
    const data = response.data;
    const results = data.results || [];
 
    allRecords.push(...results);
    console.log(`  Page ${page}: ${results.length} facilities (running total: ${allRecords.length} / ${data.count})`);
 
    // If `next` is null or missing, we've reached the last page
    if (!data.next) {
      console.log(`  All ${allRecords.length} facilities listed.`);
      break;
    }
 
    page++;
    await sleep(300); // Small polite delay between listing pages
  }
 
  return allRecords;
}
 
// =============================================================================
// STEP 2 — FETCH FULL FACILITY DETAILS
// =============================================================================
 
/**
 * fetchFacilityDetail(facilityId)
 * ────────────────────────────────
 * Fetches the full detail record for a single facility using its UUID.
 *
 * The detail endpoint returns many more fields than the listing endpoint:
 *   - lat_long coordinates
 *   - number of beds/cots
 *   - services offered
 *   - contact information
 *   - human resources
 *   - operational hours
 *   - regulatory/approval status
 *   - and more
 *
 * We use the facility's UUID (not its numeric code) because UUIDs are
 * the stable primary keys in the KMHFR system.
 *
 * @param {string} facilityId - UUID like "cb2fe447-9a36-43fb-..."
 * @returns {Promise<object|null>} - full facility detail object, or null on failure
 */
async function fetchFacilityDetail(facilityId) {
  // The detail endpoint is: /api/facilities/facilities/{uuid}/
  const url = `${CONFIG.KMHFR_BASE_URL}${facilityId}/?format=json`;
 
  const response = await axios.get(url, {
    headers: {
      "Accept": "application/json",
      "User-Agent": "Mozilla/5.0 (Garissa County GIS Sync)"
    }
  });
 
  return response.data;
}
 
/**
 * fetchAllFacilityDetails(facilityList)
 * ──────────────────────────────────────
 * Fetches full details for every facility in the list.
 *
 * To avoid hammering the KMHFR API with 284 simultaneous requests,
 * we process in small concurrent batches (controlled by CONFIG.CONCURRENCY).
 *
 * After each batch, we wait CONFIG.BATCH_DELAY_MS before the next batch.
 *
 * Facilities without coordinates (lat_long is null) are SKIPPED because
 * ArcGIS needs a point geometry — a facility with no location can't be
 * placed on a map.
 *
 * @param {Array} facilityList - array from fetchAllFacilityIds()
 * @returns {Promise<Array>} - array of full detail objects (with coordinates)
 */
async function fetchAllFacilityDetails(facilityList) {
  console.log(`\n STEP 2 — Fetching full details for ${facilityList.length} facilities...`);
  console.log(`  (Concurrency: ${CONFIG.CONCURRENCY}, Delay: ${CONFIG.BATCH_DELAY_MS}ms between batches)\n`);
 
  const detailedFacilities = [];
  const skipped  = [];  // Facilities with no coordinates
  const failed   = [];  // Facilities that errored during fetch
 
  // Process in batches of CONCURRENCY
  for (let i = 0; i < facilityList.length; i += CONFIG.CONCURRENCY) {
    const batch = facilityList.slice(i, i + CONFIG.CONCURRENCY);
    const batchNum = Math.floor(i / CONFIG.CONCURRENCY) + 1;
 
    // Fire all requests in this batch simultaneously (Promise.allSettled
    // means even if one fails, the others still complete)
    const batchResults = await Promise.allSettled(
      batch.map(async (record) => {
        const detail = await fetchFacilityDetail(record.id);
 
        // Check for coordinates — skip if missing (common for newly registered facilities)
        const [lat, lng] = detail.lat_long || [null, null];
        if (lat == null || lng == null) {
          console.log(`  SKIP (no coords): ${detail.name || record.id}`);
          skipped.push({ id: record.id, name: detail.name, reason: "no coordinates" });
          return null; // Signal to skip this facility
        }
 
        console.log(`[${i + batch.indexOf(record) + 1}/${facilityList.length}] ${detail.name}`);
        return detail;
      })
    );
 
    // Collect results from this batch
    for (const result of batchResults) {
      if (result.status === "fulfilled" && result.value !== null) {
        detailedFacilities.push(result.value);
      } else if (result.status === "rejected") {
        // This facility's request threw an error (network issue, 404, etc.)
        console.error(`Error: ${result.reason?.message || result.reason}`);
        failed.push({ error: result.reason?.message });
      }
      // null values (skipped for no coords) are already logged above
    }
 
    // Wait between batches (skip the wait after the very last batch)
    if (i + CONFIG.CONCURRENCY < facilityList.length) {
      await sleep(CONFIG.BATCH_DELAY_MS);
    }
  }
 
  // Summary
  console.log(`\n Detail fetch summary:`);
  console.log(` With coordinates: ${detailedFacilities.length}`);
  console.log(` Skipped (no coords): ${skipped.length}`);
  console.log(` Errors: ${failed.length}`);
 
  return { detailedFacilities, skipped, failed };
}
 
// =============================================================================
// STEP 3 — TRANSFORM TO ARCGIS FEATURE FORMAT
// =============================================================================
 
/**
 * toArcGISFeature(facility)
 * ──────────────────────────
 * Converts a KMHFR facility detail object into the ArcGIS REST API
 * "feature" format that the addFeatures endpoint accepts.
 *
 * An ArcGIS feature has two parts:
 *   1. geometry  — the point location (x = longitude, y = latitude)
 *   2. attributes — flat key/value pairs that become the attribute table columns
 *
 * IMPORTANT NOTES:
 * - ArcGIS uses x for longitude and y for latitude (reversed from what you might expect)
 * - We use spatialReference wkid 4326 = standard WGS84 (same as GPS/Google Maps)
 * - Complex nested objects (arrays like services, contacts) must be serialized
 *   to JSON strings because ArcGIS attribute columns only hold scalar values
 * - Booleans must be converted to 0/1 integers (ArcGIS has no boolean field type)
 * - Null values are kept as null (ArcGIS handles nulls fine)
 *
 * @param {object} facility - full detail object from KMHFR API
 * @returns {object} - ArcGIS feature object { geometry, attributes }
 */
function toArcGISFeature(facility) {
  // lat_long comes back as [latitude, longitude] — note: lat FIRST, then lng
  const [lat, lng] = facility.lat_long || [null, null];
 
  // Serialize services list to a clean comma-separated string
  // e.g. "Outpatient, MCH/FP, VCT, ANC"
  const servicesStr = (facility.facility_services || [])
    .map((s) => s.service_name)
    .filter(Boolean)
    .join(", ") || null;
 
  // Serialize contacts to "Type: Value" format
  // e.g. "Phone: 0712345678, Email: info@facility.ke"
  const contactsStr = (facility.facility_contacts || [])
    .map((c) => `${c.contact_type_name}: ${c.contact}`)
    .filter(Boolean)
    .join(", ") || null;
 
  // Serialize human resources to "Role (count)" format
  // e.g. "Clinical Officer (2), Nurse (4)"
  const hrStr = (facility.facility_humanresources || [])
    .map((h) => `${h.name} (${h.count})`)
    .filter(Boolean)
    .join(", ") || null;
 
  return {
    // ── GEOMETRY (Point) ────────────────────────────────────────────────────
    geometry: {
      x: lng,  // ← Longitude goes into x
      y: lat,  // ← Latitude goes into y
      spatialReference: { wkid: 4326 } // WGS84 — standard GPS coordinate system
    },
 
    // ── ATTRIBUTES (Field values in the attribute table) ───────────────────
    attributes: {
 
      // Identity fields
      facility_id:          facility.id             || null,
      code:                 facility.code           || null,
      name:                 facility.name           || null,
      official_name:        facility.official_name  || null,
 
      // Classification
      facility_type_name:     facility.facility_type_name    || null,
      facility_type_parent:   facility.facility_type_parent  || null,
      facility_type_category: facility.facility_type_category || null,
      keph_level_name:        facility.keph_level_name       || null,
 
      // Ownership and status
      owner_name:             facility.owner_name             || null,
      owner_type_name:        facility.owner_type_name        || null,
      operation_status_name:  facility.operation_status_name  || null,
      regulatory_status_name: facility.regulatory_status_name || null,
      admission_status_name:  facility.admission_status_name  || null,
 
      // Administrative location (hierarchical — useful for filtering on the map)
      county_name:       facility.county_name       || null,
      sub_county_name:   facility.sub_county_name   || null,
      constituency_name: facility.constituency_name || null,
      ward_name:         facility.ward_name         || null,
 
      // Capacity — use ?? 0 so we get 0 not null for numeric fields
      number_of_beds:             facility.number_of_beds             ?? 0,
      number_of_cots:             facility.number_of_cots             ?? 0,
      number_of_inpatient_beds:   facility.number_of_inpatient_beds   ?? 0,
      number_of_maternity_beds:   facility.number_of_maternity_beds   ?? 0,
      number_of_icu_beds:         facility.number_of_icu_beds         ?? 0,
      number_of_hdu_beds:         facility.number_of_hdu_beds         ?? 0,
 
      // Opening hours — stored as 0/1 integers (ArcGIS has no boolean type)
      open_whole_day:        facility.open_whole_day        ? 1 : 0,
      open_weekends:         facility.open_weekends         ? 1 : 0,
      open_public_holidays:  facility.open_public_holidays  ? 1 : 0,
      open_late_night:       facility.open_late_night       ? 1 : 0,
 
      // Accreditation and reporting flags
      nhif_accreditation:    facility.nhif_accreditation    ? 1 : 0,
      is_approved:           facility.is_approved           ? 1 : 0,
      reporting_in_dhis:     facility.reporting_in_dhis     ? 1 : 0,
 
      // Population and dates
      facility_catchment_population: facility.facility_catchment_population ?? null,
      date_established: facility.date_established || null,
      date_approved:    facility.date_approved    || null,
      average_rating:   facility.average_rating   ?? 0,
 
      // Serialized multi-value fields (stored as strings in ArcGIS)
      services:         servicesStr,
      contacts:         contactsStr,
      human_resources:  hrStr,
    }
  };
}
 
// =============================================================================
// STEP 4 — ARCGIS ENTERPRISE AUTHENTICATION
// =============================================================================
 
/**
 * getArcGISToken()
 * ─────────────────
 * Authenticates with your ArcGIS Enterprise portal and returns a token.
 *
 * ArcGIS Enterprise uses token-based authentication. You exchange your
 * username and password for a short-lived token (typically valid for 60 mins).
 * Every subsequent API call must include this token to be authorised.
 *
 * HOW IT WORKS:
 *   POST /portal/sharing/rest/generateToken
 *   with: username, password, client=referer, referer=<portal url>, f=json
 *   → returns: { token: "abc123...", expires: 1234567890 }
 *
 * PUBLISHER ROLE NOTE:
 *   Your Publisher role is sufficient to call addFeatures on a Feature Layer
 *   that you own or that has been shared with you with edit permissions.
 *   You do NOT need admin rights for this operation.
 *
 * @returns {Promise<string>} - the token string to include in further requests
 */
async function getArcGISToken() {
  console.log("\n STEP 4 — Authenticating with ArcGIS Enterprise...");
 
  const tokenUrl = `${CONFIG.ARCGIS_PORTAL_URL}/sharing/rest/generateToken`;
 
  const result = await postFormData(tokenUrl, {
    username: CONFIG.ARCGIS_USERNAME,
    password: CONFIG.ARCGIS_PASSWORD,
    client:   "referer",                 // Required by ArcGIS token endpoint
    referer:  CONFIG.ARCGIS_PORTAL_URL,  // Must match what client= says
    expiration: 120,                     // Token valid for 120 minutes
    f:        "json"                     // Always include f=json for ArcGIS REST
  });
 
  // ArcGIS returns errors in the JSON body even with HTTP 200
  if (result.error) {
    throw new Error(`ArcGIS auth failed: ${result.error.message} (code ${result.error.code})`);
  }
 
  if (!result.token) {
    throw new Error("ArcGIS returned no token. Check your username and password.");
  }
 
  console.log("  Token obtained successfully.");
  return result.token;
}
 
// =============================================================================
// STEP 5 — PUSH FEATURES TO ARCGIS ENTERPRISE FEATURE LAYER
// =============================================================================
 
/**
 * pushFeaturesToArcGIS(features, token)
 * ──────────────────────────────────────
 * Uploads ArcGIS feature objects to your Feature Layer in chunks.
 *
 * WHY CHUNKS?
 *   Sending 284 features in one request can time out or fail.
 *   We split into chunks of CONFIG.ARCGIS_CHUNK_SIZE (100) so each request
 *   is fast and if one fails, we only lose that chunk (not everything).
 *
 * THE OPERATION:
 *   We use addFeatures (not applyEdits). addFeatures is the simplest
 *   way to add new records. If you need to UPDATE existing records
 *   (re-run the sync), you would use deleteFeatures first, then addFeatures,
 *   or use applyEdits with updates. For now, addFeatures is what you need.
 *
 * ARCGIS ENTERPRISE SPECIFICS:
 *   - The token goes in the POST body as a field (not in a header)
 *   - features must be JSON-stringified (not the raw array)
 *   - f=json tells ArcGIS to return JSON (it can also return HTML/pjson)
 *
 * @param {Array}  features - array of ArcGIS feature objects from toArcGISFeature()
 * @param {string} token    - authentication token from getArcGISToken()
 * @returns {Promise<object>} - { success: number, failed: number, errors: [] }
 */
async function pushFeaturesToArcGIS(features, token) {
  console.log(`\n STEP 5 — Pushing ${features.length} features to ArcGIS Enterprise...`);
 
  const totalChunks = Math.ceil(features.length / CONFIG.ARCGIS_CHUNK_SIZE);
  const stats = { success: 0, failed: 0, errors: [] };
 
  for (let i = 0; i < features.length; i += CONFIG.ARCGIS_CHUNK_SIZE) {
    const chunk = features.slice(i, i + CONFIG.ARCGIS_CHUNK_SIZE);
    const chunkNum = Math.floor(i / CONFIG.ARCGIS_CHUNK_SIZE) + 1;
 
    process.stdout.write(`  ↑ Chunk ${chunkNum}/${totalChunks} (${chunk.length} features)... `);
 
    try {
      const result = await postFormData(
        `${CONFIG.FEATURE_LAYER_URL}/addFeatures`,
        {
          features: JSON.stringify(chunk), // Must be a stringified JSON array
          token:    token,                 // Auth token in POST body (ArcGIS standard)
          f:        "json"
        }
      );
 
      // ArcGIS can return HTTP 200 but still report errors in the JSON body
      if (result.error) {
        throw new Error(`ArcGIS error ${result.error.code}: ${result.error.message}`);
      }
 
      // Parse per-feature results (each feature has its own success/fail status)
      const addResults = result.addResults || [];
      const succeeded  = addResults.filter((r) => r.success).length;
      const failedInChunk = addResults.filter((r) => !r.success);
 
      stats.success += succeeded;
      stats.failed  += failedInChunk.length;
 
      if (failedInChunk.length > 0) {
        // Some features in this chunk failed — log the reasons
        const reasons = failedInChunk
          .map((r) => r.error?.description || r.error?.message || "Unknown")
          .join("; ");
        console.log(`${succeeded} added, ${failedInChunk.length} failed: ${reasons}`);
        stats.errors.push(`Chunk ${chunkNum}: ${reasons}`);
      } else {
        console.log(`${succeeded} added`);
      }
 
    } catch (err) {
      console.error(`FAILED: ${err.message}`);
      stats.failed += chunk.length;
      stats.errors.push(`Chunk ${chunkNum}: ${err.message}`);
    }
 
    // Wait between chunks to avoid overloading ArcGIS
    if (i + CONFIG.ARCGIS_CHUNK_SIZE < features.length) {
      await sleep(CONFIG.BATCH_DELAY_MS);
    }
  }
 
  return stats;
}
 
// =============================================================================
// MAIN — ORCHESTRATES ALL STEPS
// =============================================================================
 
/**
 * main()
 * ───────
 * The entry point that runs all 5 steps in sequence.
 * Any uncaught error will be caught at the bottom and reported cleanly.
 */
async function main() {
  console.log("╔══════════════════════════════════════════════════════════╗");
  console.log("║   KMHFR → ArcGIS Enterprise: Health Facilities Sync     ║");
  console.log("║   County: Garissa                                        ║");
  console.log("╚══════════════════════════════════════════════════════════╝");
  console.log(`  Started: ${new Date().toLocaleString()}`);
 
  // ── STEP 1: Get the list of all facility IDs / summary records ────────────
  const facilityList = await fetchAllFacilityIds();
 
  // ── STEP 2: Fetch full detail for every facility ──────────────────────────
  const { detailedFacilities, skipped, failed: fetchFailed } = await fetchAllFacilityDetails(facilityList);
 
  // Save raw data to disk — this is your safety net.
  // If the ArcGIS push fails, you can modify the script to read from this
  // file instead of re-fetching everything from KMHFR.
  console.log(`\n Saving raw data to ${CONFIG.RAW_OUTPUT_FILE}...`);
  fs.writeFileSync(
    CONFIG.RAW_OUTPUT_FILE,
    JSON.stringify({ count: detailedFacilities.length, facilities: detailedFacilities }, null, 2),
    "utf8"
  );
  console.log("  ✓ Raw data saved.");
 
  // ── STEP 3: Transform all facilities to ArcGIS feature format ────────────
  console.log("\n STEP 3 — Transforming facilities to ArcGIS feature format...");
  const arcgisFeatures = detailedFacilities.map(toArcGISFeature);
  console.log(`  ✓ ${arcgisFeatures.length} features ready.`);
 
  // ── STEP 4: Authenticate with ArcGIS Enterprise ──────────────────────────
  const token = await getArcGISToken();
 
  // ── STEP 5: Push to ArcGIS Feature Layer ─────────────────────────────────
  const pushStats = await pushFeaturesToArcGIS(arcgisFeatures, token);
 
  // ── FINAL REPORT ──────────────────────────────────────────────────────────
  console.log("\n╔══════════════════════════════════════════════════════════╗");
  console.log("║                     SYNC COMPLETE                       ║");
  console.log("╚══════════════════════════════════════════════════════════╝");
  console.log(`  Facilities in county:    ${facilityList.length}`);
  console.log(`  Details fetched:         ${detailedFacilities.length}`);
  console.log(`  Skipped (no coords):     ${skipped.length}`);
  console.log(`  Fetch errors:            ${fetchFailed.length}`);
  console.log(`  ─────────────────────────────────`);
  console.log(`  Pushed to ArcGIS:        ${pushStats.success}`);
  console.log(`  ArcGIS push failures:    ${pushStats.failed}`);
  console.log(`  Finished: ${new Date().toLocaleString()}`);
 
  // Save a record of anything that failed so you can investigate / retry
  if (pushStats.errors.length > 0 || fetchFailed.length > 0) {
    const failLog = { fetchErrors: fetchFailed, pushErrors: pushStats.errors, skipped };
    fs.writeFileSync(CONFIG.FAILED_OUTPUT_FILE, JSON.stringify(failLog, null, 2), "utf8");
    console.log(`\n Failures saved to ${CONFIG.FAILED_OUTPUT_FILE}`);
  }
}
 
// =============================================================================
// ENTRY POINT — Run main() and catch any top-level errors
// =============================================================================
 
main().catch((err) => {
  console.error("\n FATAL ERROR:", err.message);
  console.error(err.stack);
  process.exit(1);
});