/**
 * Normalization helpers for qq_group_admin. Keep OneBot/NapCat snake_case
 * responses compact and predictable without leaking unrelated profile data.
 */

function text(value) {
  return value === undefined || value === null ? '' : String(value)
}

function finiteNumber(value) {
  if (value === undefined || value === null || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined))
}

export function groupRoleCanManage(role) {
  const normalized = text(role).toLowerCase()
  return normalized === 'owner' || normalized === 'admin'
}

/** @param {any} row */
export function normalizeAdminMember(row) {
  const level = finiteNumber(row?.level)
  const titleExpireTime = finiteNumber(row?.title_expire_time ?? row?.titleExpireTime)
  const shutUpTimestamp = finiteNumber(row?.shut_up_timestamp ?? row?.shutUpTimestamp)
  return compact({
    userId: text(row?.user_id ?? row?.userId ?? row?.uin),
    nickname: text(row?.nickname ?? row?.nick),
    card: text(row?.card ?? row?.cardName),
    role: text(row?.role).toLowerCase(),
    ...(level === undefined ? {} : { level }),
    title: typeof row?.title === 'string' ? row.title : typeof row?.specialTitle === 'string' ? row.specialTitle : '',
    ...(titleExpireTime === undefined ? {} : { titleExpireTime }),
    ...(shutUpTimestamp === undefined ? {} : { shutUpTimestamp }),
  })
}

/** @param {any} row */
export function normalizeGroupAdminInfo(row) {
  const groupId = text(row?.group_id ?? row?.groupId)
  const allShut = finiteNumber(row?.group_all_shut ?? row?.groupAllShut)
  return compact({
    groupId,
    groupName: text(row?.group_name ?? row?.groupName),
    ...(finiteNumber(row?.member_count ?? row?.memberCount) === undefined ? {} : { memberCount: finiteNumber(row?.member_count ?? row?.memberCount) }),
    ...(finiteNumber(row?.max_member_count ?? row?.maxMemberCount) === undefined ? {} : { maxMemberCount: finiteNumber(row?.max_member_count ?? row?.maxMemberCount) }),
    ...(allShut === undefined ? {} : { wholeBan: allShut !== 0 }),
  })
}

/** @param {any} row */
export function normalizeAtAllRemain(row) {
  if (row === null || typeof row !== 'object') return undefined
  return compact({
    canAtAll: typeof row.can_at_all === 'boolean' ? row.can_at_all : undefined,
    remainForGroup: finiteNumber(row.remain_at_all_count_for_group ?? row.remainAtAllCountForGroup),
    remainForUser: finiteNumber(row.remain_at_all_count_for_uin ?? row.remainAtAllCountForUin),
  })
}

/** @param {unknown} data */
export function normalizeGroupShutList(data) {
  const rows = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.members) ? data.members : []
  return rows
    .filter(row => row !== null && typeof row === 'object')
    .map(row => compact({
      userId: text(row.user_id ?? row.userId ?? row.uin),
      nickname: text(row.nickname ?? row.nick ?? row.card),
      shutUpTime: finiteNumber(row.shut_up_time ?? row.shutUpTime ?? row.time),
    }))
    .filter(row => row.userId.length > 0)
}

/** @param {unknown} data */
export function normalizeGroupNotices(data) {
  const rows = Array.isArray(data) ? data : []
  return rows
    .filter(row => row !== null && typeof row === 'object')
    .map(row => compact({
      noticeId: text(row.notice_id ?? row.noticeId),
      senderId: text(row.sender_id ?? row.senderId),
      publishTime: finiteNumber(row.publish_time ?? row.publishTime),
      text: text(row.message?.text ?? row.text),
      pinned: typeof row.pinned === 'boolean' ? row.pinned : undefined,
      sendToNewMember: typeof row.send_to_new_member === 'boolean' ? row.send_to_new_member : undefined,
    }))
    .filter(row => row.noticeId.length > 0 || row.text.length > 0)
}

/**
 * Preserve the upstream NapCat error wording, retcode and code so failed
 * admin actions can be reported without inventing a friendlier cause.
 * @param {unknown} error
 * @param {string} onebotAction
 */
export function groupAdminError(error, onebotAction) {
  const details = error !== null && typeof error === 'object' && error.details !== null && typeof error.details === 'object'
    ? error.details
    : {}
  return compact({
    error: String(error?.message ?? error),
    errorCode: typeof error?.code === 'string' ? error.code : undefined,
    onebotAction,
    ...(finiteNumber(details.retcode) === undefined ? {} : { retcode: finiteNumber(details.retcode) }),
    ...(typeof details.wording === 'string' && details.wording.length > 0 ? { wording: details.wording } : {}),
  })
}
