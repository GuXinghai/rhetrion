import { win32 } from "node:path";
import { pathToFileURL } from "node:url";
import {
  isWindowsFilesystemAdapter,
  isWindowsFilesystemAlreadyExists,
  isWindowsFilesystemIdentity,
  loadWindowsSourceReadBinding,
  loadWindowsLegacyStateReadBinding,
} from "./windows-filesystem.js";

const CONTRACT_VERSION = "windows-credential-audit-file-guard-v1";
const trustedErrors = new WeakSet();
const ERROR_CODES = new Set([
  "invalid_configuration", "unavailable", "security_policy", "release_failed", "foreign", "already_exists",
]);

export class WindowsProtectedSqliteError extends Error {
  constructor(code) {
    if (!ERROR_CODES.has(code)) throw new TypeError("Unknown protected SQLite error code");
    super("Windows protected SQLite operation failed");
    this.name = "WindowsProtectedSqliteError";
    this.code = code;
    trustedErrors.add(this);
  }
}

export function isWindowsProtectedSqliteError(error) {
  return Boolean(error && trustedErrors.has(error)
    && Object.getPrototypeOf(error) === WindowsProtectedSqliteError.prototype);
}

function fail(code) { throw new WindowsProtectedSqliteError(code); }

function validProtectedDatabaseInspection(value) {
  try {
    return value !== null && typeof value === "object" && !Array.isArray(value)
      && value.isDirectory === false
      && value.isRegularFile === true
      && value.isReparsePoint === false
      && value.ownerMatches === true
      && value.nullDacl === false
      && value.daclProtected === true
      && value.broadAccess === false
      && value.nonOwnerAllow === false
      && value.unrecognizedAce === false
      && value.finalPathResolved === true
      && isWindowsFilesystemIdentity(value.identity)
      && value.identity.linkCount === 1;
  } catch {
    return false;
  }
}

function sameIdentity(left, right) {
  return left?.volumeSerialNumber === right?.volumeSerialNumber
    && left?.fileId === right?.fileId
    && left?.linkCount === right?.linkCount;
}

// SQLite may delete and re-create WAL coordination files. Reserve these
// names with explicit ACLs and keep native, no-delete leases while SQLite
// runs. Release only the sidecars for SQLite's final close under the protected
// parent and main-file lease so normal checkpoint cleanup can remove them.
// Use a frozen main file for cold reads, so SQLite cannot create sidecars.
export function acquireProtectedWalSqlite({ path, create = false, readOnly = false, allowColdCoordination = null }) {
  const native = loadWindowsSourceReadBinding();
  const held = [];
  let created = false;
  const releaseFrom = offset => {
    let failed = false;
    for (const { binding, lease } of held.splice(offset).reverse()) {
      try { binding.closeSourceFile(lease); } catch { failed = true; }
    }
    if (failed) fail("release_failed");
  };
  const close = () => releaseFrom(0);
  const inspect = file => {
    try { return native.inspectPath(file); }
    catch (error) {
      if (error?.code === "WINDOWS_FILESYSTEM_NOT_FOUND" || error?.code === "ENOENT") return null;
      throw error;
    }
  };
  const protect = (file, binding = native, frozen = false) => {
    const lease = frozen ? binding.openLegacyStateFile(file) : binding.openSourceFile(file);
    held.push({ binding, lease });
    if (!validProtectedDatabaseInspection(inspect(file))) fail("security_policy");
    return lease;
  };
  const reserve = file => {
    try { native.createFile(file, Buffer.alloc(0)); return true; }
    catch (error) {
      if (error?.code !== "WINDOWS_FILESYSTEM_ALREADY_EXISTS" && error?.code !== "EEXIST") throw error;
      return false;
    }
  };
  try {
    native.ensureDirectory(win32.dirname(path));
    if (create && !readOnly) {
      created = reserve(path);
      if (!created) fail("unavailable");
    }
    if (!inspect(path)) fail("unavailable");
    const main = protect(path);
    const wal = `${path}-wal`, shm = `${path}-shm`, journal = `${path}-journal`;
    let hasWal = inspect(wal) !== null, hasShm = inspect(shm) !== null;
    if (inspect(journal)) fail("security_policy");
    if (readOnly && !hasWal && !hasShm) {
      if (allowColdCoordination?.(native.readSourceFile(main, 0, 100)) === true) {
        reserve(wal);
        reserve(shm);
        hasWal = true;
        hasShm = true;
      } else {
        const frozen = loadWindowsLegacyStateReadBinding();
        protect(path, frozen, true);
        if (inspect(wal) || inspect(shm) || inspect(journal)) fail("unavailable");
        return { path: `${pathToFileURL(path).href}?immutable=1&mode=ro`, created, close };
      }
    }
    if (!created) {
      const header = native.readSourceFile(main, 0, 20);
      if (header.length !== 20 || header.subarray(0, 16).toString("ascii") !== "SQLite format 3\0"
          || header[18] !== 2 || header[19] !== 2) fail("security_policy");
    }
    if (readOnly && (!hasWal || !hasShm)) fail("unavailable");
    if (!readOnly) {
      if (!hasWal) reserve(wal);
      if (!hasShm) reserve(shm);
    }
    protect(wal);
    protect(shm);
    if (inspect(journal)) fail("security_policy");
    return { path, created, close, beforeClose: () => releaseFrom(1) };
  } catch (error) {
    try { close(); } catch { /* Keep the acquisition error. */ }
    if (isWindowsProtectedSqliteError(error)) throw error;
    fail(nativeErrorCode(error, "acquire"));
  }
}

/**
 * Create or inspect one collector SQLite database with a native protected DACL.
 * This does not hold a SQLite path lease or claim path-walk race safety.
 */
export function prepareProtectedSqliteDatabaseFile({
  adapter,
  path,
  createIfMissing = false,
} = {}) {
  let valid = false;
  try {
    valid = isWindowsFilesystemAdapter(adapter)
      && typeof path === "string"
      && path.length > 0
      && path.length <= 4_096
      && !path.includes("\0")
      && win32.isAbsolute(path)
      && typeof createIfMissing === "boolean";
  } catch {
    valid = false;
  }
  if (!valid) fail("invalid_configuration");

  try {
    // The native operation creates missing directories with protected
    // owner-only DACLs and validates existing final directories without repair.
    adapter.ensureDirectory(win32.dirname(path));
  } catch {
    fail("security_policy");
  }

  let created = false;
  let createdIdentity = null;
  if (createIfMissing) {
    try {
      createdIdentity = adapter.createFile(path, Buffer.alloc(0));
      created = true;
    } catch (error) {
      if (!isWindowsFilesystemAlreadyExists(error)) fail("unavailable");
      // EEXIST is an existing object, including an empty file. It must pass
      // inspection and remain on the existing-schema validation path.
    }
  }

  let inspection;
  try {
    inspection = adapter.inspectPath(path);
  } catch {
    fail("unavailable");
  }
  if (!validProtectedDatabaseInspection(inspection)
      || (created && !sameIdentity(createdIdentity, inspection.identity))) {
    fail("security_policy");
  }
  return Object.freeze({ created, identity: inspection.identity });
}

function nativeErrorCode(error, operation) {
  let code;
  try { code = error?.code; } catch { /* Native details never escape. */ }
  if (["WINDOWS_FILESYSTEM_SECURITY_POLICY", "WINDOWS_FILESYSTEM_REPARSE_POINT",
    "WINDOWS_FILESYSTEM_HARD_LINK", "WINDOWS_FILESYSTEM_IDENTITY_MISMATCH"].includes(code)) {
    return "security_policy";
  }
  if (code === "WINDOWS_FILESYSTEM_CREDENTIAL_AUDIT_GUARD_FOREIGN") return "foreign";
  if (code === "WINDOWS_FILESYSTEM_CREDENTIAL_AUDIT_GUARD_RELEASE_FAILED") return "release_failed";
  return operation === "release" ? "release_failed" : "unavailable";
}

export function validateProtectedSqliteBinding(native) {
  let valid = false;
  try {
    valid = native !== null && typeof native === "object"
      && typeof native.ensureDirectory === "function"
      && typeof native.createFile === "function"
      && typeof native.acquireCredentialAuditFileGuard === "function"
      && typeof native.releaseCredentialAuditFileGuard === "function"
      && native.credentialAuditFileGuardContractVersion === CONTRACT_VERSION
      && native.credentialAuditFileGuardSafe === true;
  } catch { /* Malformed bindings collapse to a fixed error. */ }
  if (!valid) fail("invalid_configuration");
  return native;
}

function validIdentity(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && typeof value.volumeSerialNumber === "string"
    && /^[0-9a-f]{16}$/u.test(value.volumeSerialNumber)
    && typeof value.fileId === "string" && /^[0-9a-f]{32}$/u.test(value.fileId)
    && value.linkCount === 1;
}

// The callers retain ownership of allowed database names and schema policy.
// This adapter only creates owner-protected files and pins their identities.
export function acquireProtectedSqliteFiles({ native, path, pathApi = win32, requireNew = false }) {
  validateProtectedSqliteBinding(native);
  let valid = false;
  try {
    valid = typeof path === "string" && path.length > 0 && path.length <= 4_096
      && !path.includes("\0") && pathApi.isAbsolute(path) && typeof requireNew === "boolean";
  } catch { /* Invalid path adapters cannot expose private details. */ }
  if (!valid) fail("invalid_configuration");
  const guards = [];
  let created = false;
  try {
    const directory = pathApi.dirname(path);
    native.ensureDirectory(pathApi.dirname(directory));
    native.ensureDirectory(directory);
    for (const file of [path, `${path}-journal`]) {
      try {
        native.createFile(file, Buffer.alloc(0));
        if (file === path) created = true;
      } catch (error) {
        let exists = false;
        try {
          exists = error?.code === "EEXIST" || error?.code === "WINDOWS_FILESYSTEM_ALREADY_EXISTS";
        } catch { /* Preserve the fixed acquisition failure. */ }
        if (!exists) throw error;
        if (requireNew) fail("already_exists");
      }
    }
    for (const file of [path, `${path}-journal`]) {
      const result = native.acquireCredentialAuditFileGuard(file);
      let guard;
      let validResult = false;
      try {
        guard = result?.guard;
        if (guard !== null && (typeof guard === "object" || typeof guard === "function")) {
          guards.push(guard);
          validResult = result !== null && typeof result === "object" && !Array.isArray(result)
            && Object.keys(result).sort().join("\0") === "guard\0identity"
            && validIdentity(result.identity);
        }
      } catch { /* Any returned guard is still released on validation failure. */ }
      if (!validResult) fail("unavailable");
    }
  } catch (error) {
    for (const guard of guards.reverse()) {
      try { native.releaseCredentialAuditFileGuard(guard); } catch { /* Preserve original failure. */ }
    }
    if (isWindowsProtectedSqliteError(error)) throw error;
    fail(nativeErrorCode(error, "acquire"));
  }
  let active = true;
  let retained = false;
  return Object.freeze({
    created,
    // Kept inside the platform owner; opaque tokens never enter projections.
    guards: Object.freeze([...guards]),
    retain() { retained = true; },
    release() {
      if (retained) return;
      if (!active) fail("foreign");
      active = false;
      let failed = false;
      for (const guard of [...guards].reverse()) {
        try { native.releaseCredentialAuditFileGuard(guard); } catch { failed = true; }
      }
      if (failed) fail("release_failed");
    },
  });
}

// A Windows guard denies journal deletion. Recover a hot rollback journal while
// SQLite holds an exclusive lock, so recovery invalidates it in place. Setting
// PERSIST alone is insufficient: recovery can otherwise delete the journal.
// Return to NORMAL and perform a read to release the temporary exclusive lock.
// Call before the first schema query; callers close the database on failure.
export function configureGuardedSqliteConnection(database) {
  try {
    database.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=PERSIST;");
    database.prepare("PRAGMA schema_version").get();
    database.exec("PRAGMA locking_mode=NORMAL; PRAGMA temp_store=MEMORY;");
    database.prepare("SELECT count(*) FROM sqlite_schema").get();
  } catch { fail("unavailable"); }
}
