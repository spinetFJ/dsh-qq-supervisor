/**
 * Public attachment shape shared by the runtime history ledger and the
 * attachments service. Moved verbatim out of runtime.js so both sides import
 * one definition; raw signed URLs and download ids never reach the model.
 */

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined))
}

/** The model sees attachment metadata without raw signed URLs or download ids. */
export function publicAttachment(row) {
  return compact({
    id: row.id,
    kind: row.kind,
    name: row.name,
    size: row.size,
    path: row.path,
    status: row.status,
    error: row.error,
  })
}
