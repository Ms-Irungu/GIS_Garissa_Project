# Health Facilities Sync

A Node.js script to synchronize health facility data from the Kenya Master Health Facility Registry (KMHFR) API to an ArcGIS Feature Layer.

## Description

This script performs the following operations:

1. Reads facility records from a local JSON file (`garissa.json`)
2. Fetches detailed facility information from the KMHFR API
3. Maps the data to ArcGIS feature format with point geometry
4. Pushes the features to a specified ArcGIS Feature Layer

The script handles concurrency, rate limiting, and error recovery to ensure reliable data synchronization.

## Installation

1. Clone or download this repository
2. Install dependencies:
   ```bash
   npm install
   ```

## Dependencies

- `axios`: For making HTTP requests to the KMHFR API
- `node-fetch`: For posting data to the ArcGIS REST API

## Usage

1. Prepare your facility data in JSON format (see `garissa.json` for example structure)
2. Update the configuration constants in `index.js` if needed:
   - `FACILITIES_JSON_PATH`: Path to your JSON file
   - `KMHFR_BASE_URL`: KMHFR API base URL
   - `FEATURE_LAYER_URL`: Your ArcGIS Feature Layer URL
   - `CONCURRENCY`: Number of concurrent requests
   - `BATCH_DELAY_MS`: Delay between batches to avoid rate limiting

3. Run the script:
   ```bash
   node index.js
   ```

## Configuration

The script uses the following configuration variables (defined at the top of `index.js`):

- **FACILITIES_JSON_PATH**: Path to the JSON file containing facility records
- **KMHFR_BASE_URL**: Base URL for the KMHFR API
- **FEATURE_LAYER_URL**: URL of the ArcGIS Feature Layer to update
- **CONCURRENCY**: Number of facilities to process concurrently (default: 5)
- **BATCH_DELAY_MS**: Delay in milliseconds between batches (default: 500)

## Input Data Format

The input JSON file should contain an array of facility objects with at least a `code` field. Example:

```json
[
  {
    "code": 22719,
    "name": "Example Facility",
    ...
  }
]
```

## Output

The script will:

- Log progress for each facility being processed
- Display a summary of successful additions, skips, and failures
- Report any errors encountered during the sync process

## Error Handling

- Facilities without valid coordinates are skipped
- Failed API requests are retried up to 3 times
- ArcGIS upload errors are logged with details
- The script continues processing even if individual facilities fail

## License

ISC
