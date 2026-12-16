import { readMembership } from './membership-catalog.mjs';

export function validRule(r) {
  return r && ['blue','green','amber','purple','gray'].includes(r.color)
    && typeof r.enabled === 'boolean' && ['high','normal','low','trial'].includes(r.priority)
    && (r.limit === null ? r.priority !== 'trial' : Number.isSafeInteger(r.limit) && r.limit > 0);
}
export function readTags(root) {
  const tags = readMembership(root, 'tags');
  if (tags.some(tag => tag.rule !== undefined && !validRule(tag.rule))) throw new Error('标签规则无效');
  return tags;
}
