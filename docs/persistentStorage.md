# Persistent Storage

This document describes Ocean Node **Persistent Storage** at a high level: what it is, how it is structured, how access control works, and how to use it via **P2P commands** and **HTTP endpoints**.

---

## What it is

Persistent Storage is a simple bucket + file store intended for **long-lived artifacts** that Ocean Node needs to keep across requests and across restarts, and to reference later (e.g. as file objects for compute).

Key primitives:

- **Bucket**: a logical container for files.
- **File**: binary content stored inside a bucket.
- **Bucket registry**: the `buckets` store of the node database (a table on SQLite and PostgreSQL, an index on Elasticsearch) that keeps bucket metadata (owner, access lists, createdAt).

---

## Architecture (high level)

### Components

- **Handlers (protocol layer)**: `src/components/core/handler/persistentStorage.ts`
  - Implements protocol commands such as create bucket, list files, upload, delete, and get buckets.
  - Validates auth (token or signature) and applies high-level authorization checks.

- **Persistent storage backends (storage layer)**: `src/components/persistentStorage/*`
  - `PersistentStorageFactory`: shared functionality (bucket registry, access list checks).
  - `PersistentStorageLocalFS`: local filesystem backend.
  - `PersistentStorageS3`: S3-compatible object-store backend (AWS S3, Ceph RGW, MinIO, …) — file-store operations implemented; see [S3 backend](#s3-backend) for the current scope.

- **HTTP routes (HTTP interface)**: `src/components/httpRoutes/persistentStorage.ts`
  - Exposes REST-ish endpoints under `/api/services/persistentStorage/...` that call the same handlers.

### Data storage

Persistent Storage uses two stores:

1. **Bucket registry (node database)**

- Table or index: `buckets` (id = `bucketId`)
- Fields:
  - `bucketId` (primary key)
  - `owner` (address, stored as a string)
  - `accessListJson` (JSON-encoded access list array)
  - `createdAt` (unix timestamp)

2. **Backend data**

- `localfs`: writes file bytes to the configured folder under `buckets/<bucketId>/<fileName>`.
- `s3`: stores file bytes in one real S3 bucket (`options.bucket`); each logical `bucketId` is a
  key prefix, so an object's key is `<objectKey>/buckets/<bucketId>/<fileName>` (`objectKey` is an
  optional prefix, trimmed of surrounding slashes). Bucket metadata still lives in the registry.

---

## Ownership and access control

### Ownership

Every bucket has a single **owner** address, stored in the bucket registry.

- When a bucket is created, the node sets:
  - `owner = consumerAddress` (normalized via `ethers.getAddress`)

### Bucket access list

Each bucket stores an **AccessList[]** (per-chain list(s) of access list contract addresses):

```ts
export interface AccessList {
  [chainId: string]: string[]
}
```

This access list is used to decide whether a given `consumerAddress` is allowed to interact with a bucket.

### Bucket sharing toggle

Bucket sharing is **off by default**. Node operators turn it on with `persistentStorage.allowBucketSharing: true` (or the env var `PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING=true`, which overrides the config). While it is on, the bucket access list works as described above.

When sharing is disabled (the default):

- `createBucket` rejects a non-empty `accessLists` with **HTTP 400**; send `accessLists: []`.
- Bucket access lists are ignored: only the bucket **owner** can list, upload, download, delete, get file objects, mount the bucket in a compute job / service, or use it as an output bucket. Everyone else gets **HTTP 403**.
- `getBuckets` returns an empty list unless the caller is the `owner`.
- Access lists already stored on existing buckets are kept, so turning sharing back on restores access.
- Node status reports the setting as `persistentStorage.allowBucketSharing`.

### Where checks happen

Access checks happen at two levels:

1. **Backend enforcement** (required)

- Backend operations `listFiles`, `uploadFile`, `deleteFile`, and `getFileObject` all require `consumerAddress`.
- The base class helper `assertConsumerAllowedForBucket(consumerAddress, bucketId)` loads the bucket ACL and throws `PersistentStorageAccessDeniedError` if the consumer is not allowed.

2. **Handler enforcement** (command-specific)

- `createBucket`: additionally checks the node-level allow list `config.persistentStorage.accessLists` (who can create buckets at all).
- `getBuckets`: queries registry rows filtered by `owner` and then:
  - if `consumerAddress === owner`: returns all buckets for that owner
  - else: returns only the buckets whose ACL includes the consumer (a bucket with an empty ACL is never listed to others; nothing is listed when sharing is disabled)

### Error behavior

- Backends throw `PersistentStorageAccessDeniedError` when forbidden.
- Handlers translate that into **HTTP 403** / `status.httpStatus = 403`.

---

## Features

### Supported today

- **Create bucket**
  - Creates a bucket id (UUID), persists it in the `buckets` index with `owner` and `accessListJson`. On localfs it also creates a local directory; on s3 no object is created (the key prefix is implicit) but S3 reachability is verified first.

- **List buckets (by owner)**
  - Returns buckets from the registry filtered by `owner` (mandatory arg).
  - Applies ACL filtering for non-owners.

- **Upload file**
  - Writes a stream to the backend.
  - Enforces bucket ACL.

- **List files**
  - Returns file metadata (`name`, `size`, `lastModified`) for a bucket.
  - Enforces bucket ACL.

- **Download file**
  - Streams the raw file bytes back to the caller (HTTP or P2P).
  - Enforces bucket ACL.

- **Delete file**
  - Deletes the named file from the bucket.
  - Enforces bucket ACL.

- **getFileObject**
  - Returns fileObject format for c2d use
  - Enforces bucket ACL.

### S3 backend

The `s3` backend implements the full file-store surface above (create bucket, list buckets, upload,
list files, download incl. byte-range, delete, getFileObject, checksum/info) against any
S3-compatible endpoint (AWS S3, Ceph RGW, MinIO). It behaves identically to localfs at the handler
level — same ACL, same UUID `bucketId` and `fileName` validation (no path separators), same bucket
registry. The S3 client is SSRF-guarded: the operator-supplied `endpoint` is validated against
`ALLOWED_PRIVATE_URL_RANGES` at startup and every connection is resolved through a validating
`dns.lookup`. A private/loopback endpoint (e.g. MinIO on `localhost`) must be listed in
`ALLOWED_PRIVATE_URL_RANGES`.

### Not implemented yet

- **S3 + compute mounting (Phase 3).** The `s3` backend cannot yet be mounted into C2D compute jobs
  or on-demand services — `getDockerMountObject` / `getDockerOutputMountObject` throw
  `PersistentStorageS3MountNotSupportedError`. Use localfs for persistent-storage-backed compute for
  now, or the `s3` backend purely as a file store.

---

## Configuration

Persistent storage is controlled by `persistentStorage` in node config.

Key fields:

- `enabled`: boolean
- `type`: `"localfs"` or `"s3"`
- `accessLists`: AccessList[] — node-level allow list to create buckets
- `allowBucketSharing`: boolean, default `false` — whether bucket access lists are honoured (see [Bucket sharing toggle](#bucket-sharing-toggle)). Env override: `PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING`
- `options`:
  - localfs: `{ "folder": "/path/to/storage" }`
  - s3: `{ endpoint, bucket, accessKeyId, secretAccessKey, objectKey?, region?, forcePathStyle? }`
    - `endpoint` (required): S3 endpoint URL (a scheme-less value is treated as `https://`).
    - `bucket` (required): the real S3 bucket all logical buckets live in.
    - `accessKeyId`, `secretAccessKey` (required): credentials. Never echoed by the admin
      config-read/write endpoints (masked, like the node private key).
    - `objectKey` (optional): key prefix inside `bucket` (`<objectKey>/buckets/<bucketId>/<fileName>`);
      trimmed of surrounding slashes, defaults to none.
    - `region` (optional, default `us-east-1`), `forcePathStyle` (optional, default `false`;
      set `true` for MinIO and most non-AWS S3-compatible services).

---

## Usage

Flow is:

- create bucket (or use existing bucket)
- list files
- upload file if needed
- GetFileObject to get object needed for c2d reference
- start c2d job using fileObject for datasets

### P2P commands

All persistent storage operations are implemented as protocol commands in the handler:

- `persistentStorageCreateBucket`
- `persistentStorageGetBuckets`
- `persistentStorageListFiles`
- `persistentStorageGetFileObject`
- `persistentStorageUploadFile`
- `persistentStorageDownloadFile`
- `persistentStorageDeleteFile`

Each command requires authentication (token or signature) based on Ocean Node’s auth configuration.

### HTTP endpoints

HTTP routes are available under `/api/services/persistentStorage/...` and call the same handlers. See `docs/API.md` for the full parameter lists and examples.

At a glance:

- `POST /api/services/persistentStorage/buckets`
- `GET /api/services/persistentStorage/buckets`
- `GET /api/services/persistentStorage/buckets/:bucketId/files`
- `GET /api/services/persistentStorage/buckets/:bucketId/files/:fileName/object`
- `GET /api/services/persistentStorage/buckets/:bucketId/files/:fileName`
- `POST /api/services/persistentStorage/buckets/:bucketId/files/:fileName`
- `DELETE /api/services/persistentStorage/buckets/:bucketId/files/:fileName`

Upload uses the raw request body as bytes and forwards it to the handler as a stream.
Download (`GET .../files/:fileName`) streams the raw file bytes back with
`Content-Type: application/octet-stream` and a `Content-Disposition` attachment header;
over P2P the same command returns the raw bytes as the response stream. The `/object`
variant instead returns the JSON file object used for c2d references.

---

## Using a bucket for compute job outputs

Compute jobs (free and paid) can store their results directly in a persistent storage bucket instead of the default `outputs.zip` archive. Pass the bucket id as `outputBucketId` in the start compute command:

```json
{
  "command": "freeStartCompute",
  "...": "...",
  "outputBucketId": "a4ad237d-dfd8-404c-a5d6-b8fc3a1f66d3"
}
```

How it works:

- The bucket directory is bind-mounted **read-write** at `/data/outputs` inside the job container, so everything the algorithm writes there lands directly in the bucket as **individual files** (no archive, no copy step). Files appear in the bucket as the job writes them.
- No local `outputs.zip` is produced and the job's results index contains no `output` entry; logs (`imageLog`, `configurationLog`, `algorithmLog`) behave as usual. Results are retrieved via the persistent storage list/get APIs.
- The consumer starting the job must be the bucket owner or on the bucket access list, otherwise the start request is rejected with `403`.
- `outputBucketId` is **mutually exclusive** with the `output` (remote storage upload) parameter — sending both returns `400`.
- Files keep the names the algorithm gives them; writing an existing name **overwrites** it, so pipelines can re-run jobs with stable filenames.
- Nested directories created by the algorithm under `/data/outputs` are not visible through the bucket API (bucket filenames are flat); algorithms should write top-level files.

### Chaining jobs

Because results are regular bucket files, they can feed the next compute job without any intermediate download — use the standard `nodePersistentStorage` file object as a dataset:

```json
{
  "command": "freeStartCompute",
  "...": "...",
  "datasets": [
    {
      "fileObject": {
        "type": "nodePersistentStorage",
        "bucketId": "a4ad237d-dfd8-404c-a5d6-b8fc3a1f66d3",
        "fileName": "result-from-previous-job.csv"
      }
    }
  ],
  "outputBucketId": "a4ad237d-dfd8-404c-a5d6-b8fc3a1f66d3"
}
```

---

## Limitations and notes

- The bucket registry lives in the node database. Nodes that share one PostgreSQL or Elasticsearch share the registry; nodes with separate databases have independent registries.
- `listBuckets(owner)` requires `owner` and only returns buckets that were created with that owner recorded.
- Filenames are constrained (no path separators) on both backends to avoid path traversal (localfs) and cross-prefix key injection (s3); `bucketId` must be a UUIDv4.
