# Garissa Health Facilities to ArcGIS Sync

A Node.js script that synchronizes health facility data from the Kenya Master Health Facility Registry (KMHFR) API to an ArcGIS Enterprise Feature Layer.

## Overview

This script automates the end-to-end process of fetching all health facilities in Garissa County from the KMHFR API and pushing them as features to an ArcGIS Enterprise Feature Layer. It intelligently handles pagination, concurrent requests, error recovery, and batch uploads.

## What the Script Does

**STEP 1 — Fetch Facility List from KMHFR**
- Retrieves all facilities for Garissa County from the KMHFR API
- Handles pagination automatically (30 records per page, ~284 total facilities)

**STEP 2 — Fetch Full Facility Details**
- For each facility ID, fetches complete detail records including:
  - Geographic coordinates (lat/long)
  - Facility type and operational status
  - Number of beds/cots
  - Services offered
  - Contact information
  - County, sub-county, ward, and constituency information
- Uses concurrency control to avoid API rate limiting (default: 5 concurrent requests)
- Automatically skips facilities without valid coordinates

**STEP 3 — Transform to ArcGIS Features**
- Converts each facility into an ArcGIS Feature with:
  - Point geometry (lon, lat)
  - Flat attribute table with all facility details

**STEP 4 — Authenticate with ArcGIS Enterprise**
- Obtains a short-lived token using provided credentials

**STEP 5 — Push Features to ArcGIS**
- Uploads features in batches of 100 (optimal ArcGIS batch size)
- Includes retry logic for failed uploads

## Installation

1. Clone or download this repository
2. Install dependencies:
   ```bash
   npm install
   ```

## Dependencies

- **axios** (`^1.15.2`): HTTP client for making requests to the KMHFR API
- **dotenv** (`^17.4.2`): Loads environment variables from a `.env` file
- **node-fetch** (`^3.3.2`): Provides the Fetch API for posting to ArcGIS REST endpoints

## Configuration

Edit the `CONFIG` object at the top of `sync_health_facilities.js`:

### KMHFR API Configuration
- **KMHFR_BASE_URL**: Base URL for KMHFR API (default: `https://api.kmhfr.health.go.ke/api/facilities/facilities/`)
- **GARISSA_COUNTY_ID**: Garissa County's UUID in KMHFR (`4c6396a2-b23a-436a-a457-50e29a7eec6f`)
- **LISTING_FIELDS**: Fields to retrieve from listing endpoint

### ArcGIS Enterprise Configuration
- **ARCGIS_PORTAL_URL**: Your ArcGIS Enterprise portal base URL
- **ARCGIS_USERNAME**: Your ArcGIS username (use environment variable `ARCGIS_USER` in production)
- **ARCGIS_PASSWORD**: Your ArcGIS password (use environment variable `ARCGIS_PASS` in production)
- **FEATURE_LAYER_URL**: Complete REST endpoint URL of your Feature Layer (e.g., `https://development.esriea.com/server/rest/services/Hosted/Health_Facilities/FeatureServer/0`)

### Performance Tuning
- **CONCURRENCY**: Number of concurrent detail requests (default: 5, safe range: 5-10)
- **BATCH_DELAY_MS**: Milliseconds to wait between batches (default: 600)
- **ARCGIS_CHUNK_SIZE**: Number of features per ArcGIS upload batch (default: 100)

## Environment Variables

Create a `.env` file in the project root with your credentials:

```
ARCGIS_USER=your_username
ARCGIS_PASS=your_password
```

This keeps sensitive credentials out of your source code.

## Usage

Run the script:
```bash
node sync_health_facilities.js
```

## Output

The script generates the following files:

- **garissa_facilities_raw.json**: Raw JSON data from KMHFR API (useful for debugging or retrying without re-fetching)
- **garissa_facilities_failed.json**: List of facilities that failed to upload (for troubleshooting and retry)
- **Console logs**: Real-time progress updates for each step

## Error Handling

- Facilities without valid coordinates are automatically skipped
- Failed API requests are retried up to 3 times with exponential backoff
- Batch uploads to ArcGIS include retry logic
- The script continues processing even if individual facilities fail
- Failed facilities are saved for manual review and retry

## Requirements

- Node.js v18 or higher
- Valid ArcGIS Enterprise credentials with Feature Layer write access
- Internet access to both KMHFR API and ArcGIS Enterprise

## License

ISC
