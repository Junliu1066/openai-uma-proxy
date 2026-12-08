import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function validRule(r) {
  return r && ['blue','green','amber','purple','gray'].includes(r.color)
    && typeof r.enabled === 'boolean' && ['high','normal','low','trial'].includes(r.priority)
    && (r.limit === null ? r.priority !== 'trial' : Number.isSafeInteger(r.limit) && r.limit > 0);
}
export function readTags(root) {
  try { return JSON.parse(readFileSync(join(root, 'tags.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export function changeTags(root, { action, tag, name, rule, ids = [] }, ErrorType) {
  const invalid = message => { throw new ErrorType(400, 'invalid_tag', message); };
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const lock = join(root, '.tags-write');
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new ErrorType(409, 'tag_busy', '正在保存标签，请稍后重试。');
    throw error;
  }
  try {
    const tags = readTags(root);
    const target = tags.find(item => item.id === tag);
    if (action !== 'tag-create' && !target && !(action === 'tag-move' && tag === '')) {
      invalid('标签不存在，请刷新后重试。');
    }
    if (action === 'tag-create' || action === 'tag-rename') {
      const label = typeof name === 'string' ? name.trim() : '';
      if (!label || label.length > 60 || /[\x00-\x1f]/u.test(label)) invalid('请输入 1 至 60 个字符的标签名称。');
      if (label === '未打标签' || tags.some(g => (action === 'tag-create' || g !== target) &&
          g.name.toLowerCase() === label.toLowerCase())) invalid('标签名称已被使用。');
      if (rule !== undefined && !validRule(rule)) invalid('请检查标签设置。小量测试必须填写正整数日上限。');
      const item = target && action !== 'tag-create' ? target : { id: randomUUID(), members: [] };
      item.name = label;
      if (rule !== undefined) {
        const { color, enabled, priority, limit } = rule;
        item.rule = { color, enabled, priority, limit };
      }
      if (action === 'tag-create') tags.push(item);
    } else if (action === 'tag-delete') tags.splice(tags.indexOf(target), 1);
    else if (action === 'tag-move') {
      const moving = new Set(ids);
      for (const g of tags) g.members = g.members.filter(id => !moving.has(id));
      target?.members.push(...ids);
    } else invalid('未知标签操作。');
    const temp = join(lock, 'tags.json');
    writeFileSync(temp, JSON.stringify(tags, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, join(root, 'tags.json'));
    return { tags };
  } finally { rmSync(lock, { recursive: true }); }
}
