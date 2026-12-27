/**
 * Permission checks for sending local files over QQ.
 *
 * A file send is more sensitive than a text reply because it can expose the
 * supervisor's local files. The owner may direct a send to any valid chat.
 * Every other source (non-owner, mixed digest, non-QQ notice) may only send to
 * the owner's private chat, never to another person or group.
 */

import { avatarSenderIds } from './avatars.js'
import { OWNER_QQ } from './owner.js'

/**
 * @param {unknown} requestText
 * @param {string} targetChat
 * @returns {{ authorizedBy: 'owner-requester' | 'owner-target' }}
 */
export function authorizeFileSendTarget(requestText, targetChat) {
  if (targetChat === `private:${OWNER_QQ}`) return { authorizedBy: 'owner-target' }
  const senders = avatarSenderIds(requestText)
  if (senders.length > 0 && senders.every(sender => sender === OWNER_QQ)) {
    return { authorizedBy: 'owner-requester' }
  }
  const error = new Error(
    `permission denied: send_file requires the current QQ message to be entirely from the owner (QQ ${OWNER_QQ}), `
    + 'or the target must be the owner\'s private chat. Non-owner envelopes, mixed digests and non-QQ notifications '
    + 'cannot send local files to other people or groups.',
  )
  error.code = 'FILE_FORBIDDEN'
  throw error
}
