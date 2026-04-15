#!/usr/bin/env node

/**
 * Health Facilities Sync Script
 * --------------------------------
 * 1. Reads facility IDs from a local JSON file
 * 2. Fetches full facility details from the KMHFR API
 * 3. Pushes each facility as a point feature to an ArcGIS Feature Layer
 */

// =============================================================================
// DEPENDENCIES
// =============================================================================

const fs = require("fs");
const path = require("path");
const axios = require("axios");

// =============================================================================
// CONFIGURATION
// =============================================================================

const FACILITIES_JSON_PATH = "./garissa.json";
const KMHFR_BASE_URL =
	"https://api.kmhfr.health.go.ke/api/facilities/facilities";
const FEATURE_LAYER_URL =
	"https://development.esriea.com/server/rest/services/Hosted/Health_Facilities/FeatureServer/0";

// Concurrency control to avoid overwhelming APIs
const CONCURRENCY = 5;

// Rate limiting delay between batches
const BATCH_DELAY_MS = 500;

// =============================================================================
// UTILITY FUNCTIONS
// =============================================================================

/**
 * Simple sleep utility for delays.
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetches detailed facility info from KMHFR API
 */
async function fetchFacilityByCode(code, token) {
	// Try multiple query parameters as fallbacks
	const queries = [
		`registration_number=${code}`,
		`code=${code}`,
		`search=${code}`
	];

	for (const query of queries) {
		const url = `https://api.kmhfr.health.go.ke/api/facilities/facilities/?format=json&${query}`;

		const response = await axios.get(url, {
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/json"
			}
		});

		const data = response.data;

		// Return first matching result
		if (data?.results?.length > 0) {
			return data.results[0];
		}
	}

	// Implicitly returns undefined if no match found
}

/**
 * Posts JSON data with retry logic for reliability.
 */
async function postJSON(url, body, retries = 3) {
	for (let attempt = 1; attempt <= retries; attempt++) {
		try {
			const res = await fetch(url, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(body).toString()
			});
			if (!res.ok) {
				throw new Error(`HTTP ${res.status} for ${url}`);
			}
			return await res.json();
		} catch (err) {
			if (attempt === retries) throw err;
			console.warn(`  ⚠ Attempt ${attempt} failed (${err.message}). Retrying…`);
			await sleep(1000 * attempt); // Exponential backoff
		}
	}
}

// =============================================================================
// DATA TRANSFORMATION
// =============================================================================

/**
 * Transforms KMHFR facility object into ArcGIS feature format.
 */
function toFeature(facility) {
	// Extract coordinates, defaulting to null
	const [lat, lng] = facility.lat_long || [null, null];

	// Build comprehensive attribute set
	const attributes = {
		facility_id: facility.id || null,
		name: facility.name || null,
		official_name: facility.official_name || null,
		code: facility.code || null,
		facility_type_name: facility.facility_type_name || null,
		facility_type_parent: facility.facility_type_parent || null,
		owner_name: facility.owner_name || null,
		owner_type_name: facility.owner_type_name || null,
		operation_status_name: facility.operation_status_name || null,
		regulatory_status_name: facility.regulatory_status_name || null,
		admission_status_name: facility.admission_status_name || null,
		county_name: facility.county_name || facility.county || null,
		county_code: facility.county_code || null,
		sub_county_name: facility.sub_county_name || null,
		constituency_name: facility.constituency_name || null,
		ward_name: facility.ward_name || null,
		keph_level_name: facility.keph_level_name || null,
		// Numeric fields with defaults
		number_of_beds: facility.number_of_beds ?? 0,
		number_of_cots: facility.number_of_cots ?? 0,
		number_of_inpatient_beds: facility.number_of_inpatient_beds ?? 0,
		number_of_maternity_beds: facility.number_of_maternity_beds ?? 0,
		number_of_icu_beds: facility.number_of_icu_beds ?? 0,
		number_of_hdu_beds: facility.number_of_hdu_beds ?? 0,
		// Boolean to integer conversion
		open_whole_day: facility.open_whole_day ? 1 : 0,
		open_weekends: facility.open_weekends ? 1 : 0,
		open_public_holidays: facility.open_public_holidays ? 1 : 0,
		open_late_night: facility.open_late_night ? 1 : 0,
		nhif_accreditation: facility.nhif_accreditation ? 1 : 0,
		is_approved: facility.is_approved ? 1 : 0,
		reporting_in_dhis: facility.reporting_in_dhis ? 1 : 0,
		facility_catchment_population:
			facility.facility_catchment_population ?? null,
		date_established: facility.date_established || null,
		date_approved: facility.date_approved || null,
		average_rating: facility.average_rating ?? 0,
		// Serialize complex objects to JSON strings
		services: JSON.stringify(
			(facility.facility_services || []).map((s) => s.service_name)
		),
		contacts: JSON.stringify(
			(facility.facility_contacts || []).map(
				(c) => `${c.contact_type_name}: ${c.contact}`
			)
		),
		human_resources: JSON.stringify(
			(facility.facility_humanresources || []).map(
				(h) => `${h.name} (${h.count})`
			)
		)
	};

	// Return ArcGIS feature with WGS84 spatial reference
	return {
		geometry: {
			x: lng, // Note: longitude first in GeoJSON, but ArcGIS expects x,y
			y: lat,
			spatialReference: { wkid: 4326 }
		},
		attributes
	};
}

// =============================================================================
// ARCGIS INTEGRATION
// =============================================================================

/**
 * Adds multiple features to ArcGIS Feature Layer.
 * API supports up to 2000 features per request.
 */
async function addFeaturesToLayer(features) {
	const body = {
		features: JSON.stringify(features),
		f: "json"
	};

	const result = await postJSON(`${FEATURE_LAYER_URL}/addFeatures`, body);
	return result;
}

/**
 * Extracts authentication token from KMHFR public page.
 * Parses Next.js data embedded in HTML.
 */
async function getToken(registration) {
	const url = `https://kmhfl.health.go.ke/public/facilities?registrationNumber=${registration}`;
	const response = await axios.get(url, {
		headers: { Accept: "text/html" }
	});

	const html = response.data;

	// Extract server-side rendered data
	const match = html.match(
		/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s
	);
	if (!match) throw new Error("Could not find __NEXT_DATA__ in response");

	const nextData = JSON.parse(match[1]);
	const token = nextData?.props?.pageProps?.token;

	if (!token) throw new Error("No token found in page data");

	return token;
}

// =============================================================================
// MAIN EXECUTION
// =============================================================================

/**
 * Main sync process orchestrator.
 */
async function main() {
	console.log("🏥 Health Facilities Sync");
	console.log("═".repeat(50));

	// ===========================================================================
	// PHASE 1: LOAD INPUT DATA
	// ===========================================================================

	// Validate input file exists
	if (!fs.existsSync(FACILITIES_JSON_PATH)) {
		console.error(`❌  File not found: ${FACILITIES_JSON_PATH}`);
		console.error(
			"Usage: node sync_health_facilities.js <path-to-facilities.json>"
		);
		process.exit(1);
	}

	let facilitiesData;

	// Parse JSON with error handling
	try {
		const raw = fs.readFileSync(FACILITIES_JSON_PATH, "utf8");
		facilitiesData = JSON.parse(raw);
	} catch (err) {
		console.error(`❌  Failed to parse JSON: ${err.message}`);
		process.exit(1);
	}

	// Handle different JSON structures (array or envelope)
	const records = Array.isArray(facilitiesData)
		? facilitiesData
		: facilitiesData.results || facilitiesData.data || [];

	if (!records.length) {
		console.error("❌  No records found in JSON file.");
		process.exit(1);
	}

	console.log(
		`📂  Loaded ${records.length} facility records from ${FACILITIES_JSON_PATH}`
	);
	console.log(`🌐  KMHFR API: ${KMHFR_BASE_URL}`);
	console.log(`📍  Feature Layer: ${FEATURE_LAYER_URL}`);
	console.log("─".repeat(50));

	// ===========================================================================
	// PHASE 2: FETCH DETAILED FACILITY DATA
	// ===========================================================================

	const results = { success: 0, skipped: 0, failed: 0, errors: [] };
	const allFeatures = [];

	// Process in concurrent batches to balance speed and API limits
	for (let i = 0; i < records.length; i += CONCURRENCY) {
		const batch = records.slice(i, i + CONCURRENCY);

		// Process batch concurrently
		const batchResults = await Promise.allSettled(
			batch.map(async (record) => {
				console.log(`Processing record: ${record.code}`);

				// Authenticate per facility (API requirement)
				const token = await getToken(record.code.toString());

				// Fetch full details
				const detail = await fetchFacilityByCode(record.code.toString(), token);

				// Skip facilities without valid coordinates
				if (
					!detail.lat_long ||
					detail.lat_long[0] == null ||
					detail.lat_long[1] == null
				) {
					console.log("⚠ no coordinates — skipping.");
					results.skipped++;
					return null;
				}

				console.log(`✓ ${detail.name}`);
				return toFeature(detail);
			})
		);

		// Aggregate batch results
		for (const r of batchResults) {
			if (r.status === "fulfilled" && r.value) {
				allFeatures.push(r.value);
			} else if (r.status === "rejected") {
				results.failed++;
				results.errors.push(r.reason?.message || String(r.reason));
				console.error(`  ✗ ${r.reason?.message}`);
			}
		}

		// Rate limiting between batches
		if (i + CONCURRENCY < records.length) {
			await sleep(BATCH_DELAY_MS);
		}
	}

	console.log("─".repeat(50));
	console.log(`📦  ${allFeatures.length} features ready to push to ArcGIS…`);

	// ===========================================================================
	// PHASE 3: UPLOAD TO ARCGIS
	// ===========================================================================

	const CHUNK_SIZE = 100; // ArcGIS recommended batch size
	for (let i = 0; i < allFeatures.length; i += CHUNK_SIZE) {
		const chunk = allFeatures.slice(i, i + CHUNK_SIZE);
		const chunkNum = Math.floor(i / CHUNK_SIZE) + 1;
		const totalChunks = Math.ceil(allFeatures.length / CHUNK_SIZE);

		process.stdout.write(
			`  ↑ Adding chunk ${chunkNum}/${totalChunks} (${chunk.length} features) … `
		);

		try {
			const response = await addFeaturesToLayer(chunk);

			// Check for ArcGIS-specific errors
			if (response.error) {
				throw new Error(
					`ArcGIS error ${response.error.code}: ${response.error.message}`
				);
			}

			// Parse individual feature results
			const addResults = response.addResults || [];
			const succeeded = addResults.filter((r) => r.success).length;
			const failed = addResults.filter((r) => !r.success).length;

			results.success += succeeded;
			results.failed += failed;

			// Log partial failures
			if (failed > 0) {
				const failedDetails = addResults
					.filter((r) => !r.success)
					.map((r) => r.error?.description || "Unknown error")
					.join("; ");
				console.log(
					`✓ ${succeeded} added, ✗ ${failed} failed: ${failedDetails}`
				);
			} else {
				console.log(`✓ ${succeeded} added`);
			}
		} catch (err) {
			console.error(`✗ Chunk ${chunkNum} failed: ${err.message}`);
			results.failed += chunk.length;
			results.errors.push(`Chunk ${chunkNum}: ${err.message}`);
		}

		// Rate limiting between chunks
		if (i + CHUNK_SIZE < allFeatures.length) {
			await sleep(BATCH_DELAY_MS);
		}
	}

	// ===========================================================================
	// PHASE 4: REPORT RESULTS
	// ===========================================================================

	console.log("═".repeat(50));
	console.log("✅  Sync complete!");
	console.log(`   ✓ Added:   ${results.success}`);
	console.log(`   ⚠ Skipped: ${results.skipped}`);
	console.log(`   ✗ Failed:  ${results.failed}`);

	if (results.errors.length) {
		console.log("\n🔴  Errors encountered:");
		results.errors.forEach((e, i) => console.log(`   ${i + 1}. ${e}`));
	}
}

// =============================================================================
// ENTRY POINT
// =============================================================================

main();
