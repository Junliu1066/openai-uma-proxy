import { readMembership } from './membership-catalog.mjs';

// Membership is display metadata. Never rewrite account IDs, credentials or routing.
export function readGroups(root) {
  return readMembership(root, 'groups');
}
