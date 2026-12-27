/**
 * Normalize OneBot contact lookups for qq_contacts. Keep only the fields a
 * supervisor needs to identify a person/group; drop sensitive profile details
 * (phone numbers, email, birthday, age, etc.) even when NapCat returns them.
 */

function text(value) {
  return value === undefined || value === null ? '' : String(value)
}

function compact(entry) {
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined && value !== ''))
}

function numberOrUndefined(value) {
  if (value === undefined || value === null || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

/** @param {any} row */
export function normalizeFriend(row) {
  return compact({
    userId: text(row?.user_id ?? row?.userId ?? row?.uin),
    nickname: text(row?.nickname ?? row?.nick ?? ''),
    remark: text(row?.remark ?? ''),
  })
}

/** @param {any} row */
export function normalizeGroup(row) {
  return compact({
    groupId: text(row?.group_id ?? row?.groupId ?? row?.id),
    groupName: text(row?.group_name ?? row?.groupName ?? row?.name ?? ''),
    groupRemark: text(row?.group_remark ?? row?.groupRemark ?? ''),
    memberCount: numberOrUndefined(row?.member_count ?? row?.memberCount),
    maxMemberCount: numberOrUndefined(row?.max_member_count ?? row?.maxMemberCount),
  })
}

/** @param {any} row */
export function normalizeGroupMember(row) {
  return compact({
    userId: text(row?.user_id ?? row?.userId ?? row?.uin),
    nickname: text(row?.nickname ?? ''),
    card: text(row?.card ?? ''),
    role: text(row?.role ?? ''),
    title: text(row?.title ?? ''),
  })
}

/** @param {unknown} rows */
function normalizeRows(rows, normalize, idField) {
  if (!Array.isArray(rows)) return []
  return rows
    .filter(row => row !== null && typeof row === 'object')
    .map(normalize)
    .filter(row => typeof row[idField] === 'string' && row[idField].length > 0)
}

/** @param {unknown} rows */
export function normalizeFriends(rows) {
  return normalizeRows(rows, normalizeFriend, 'userId')
}

/** @param {unknown} rows */
export function normalizeGroups(rows) {
  return normalizeRows(rows, normalizeGroup, 'groupId')
}

/** @param {unknown} rows */
export function normalizeGroupMembers(rows) {
  return normalizeRows(rows, normalizeGroupMember, 'userId')
}

/**
 * Case-insensitive substring filter over the supplied display fields.
 * @param {Array<Record<string, any>>} rows
 * @param {string | undefined} query
 * @param {string[]} fields
 */
export function filterContacts(rows, query, fields) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (needle.length === 0) return rows
  return rows.filter(row => fields.some(field => text(row?.[field]).toLowerCase().includes(needle)))
}

/**
 * @param {Array<Record<string, any>>} rows
 * @param {{ limit?: number, offset?: number }} [options]
 */
export function paginateContacts(rows, options = {}) {
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : 100
  const offset = Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0
  return {
    total: rows.length,
    offset,
    limit,
    hasMore: offset + limit < rows.length,
    items: rows.slice(offset, offset + limit),
  }
}
