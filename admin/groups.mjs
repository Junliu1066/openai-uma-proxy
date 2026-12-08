import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Membership is display metadata. Never rewrite account IDs, credentials or routing.
export function readGroups(root) {
  try { return JSON.parse(readFileSync(join(root, 'groups.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export function changeGroups(root, { action, group, name, ids = [] }, ErrorType) {
  const invalid = message => { throw new ErrorType(400, 'invalid_group', message); };
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const lock = join(root, '.groups-write');
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new ErrorType(409, 'group_busy', '正在保存分组，请稍后重试。');
    throw error;
  }
  try {
    const groups = readGroups(root);
    const target = groups.find(item => item.id === group);
    if (action !== 'group-create' && !target && !(action === 'group-move' && group === '')) {
      invalid('分组不存在，请刷新后重试。');
    }
    if (action === 'group-create' || action === 'group-rename') {
      const label = typeof name === 'string' ? name.trim() : '';
      if (!label || label.length > 60 || /[\x00-\x1f]/u.test(label)) invalid('请输入 1 至 60 个字符的分组名称。');
      if (label === '未分组' || groups.some(g => (action === 'group-create' || g !== target) &&
          g.name.toLowerCase() === label.toLowerCase())) invalid('分组名称已被使用。');
      if (action === 'group-create') groups.push({ id: randomUUID(), name: label, members: [] });
      else target.name = label;
    } else if (action === 'group-delete') groups.splice(groups.indexOf(target), 1);
    else if (action === 'group-move') {
      const moving = new Set(ids);
      for (const g of groups) g.members = g.members.filter(id => !moving.has(id));
      target?.members.push(...ids);
    } else invalid('未知分组操作。');
    const temp = join(lock, 'groups.json');
    writeFileSync(temp, JSON.stringify(groups, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, join(root, 'groups.json'));
    return { groups };
  } finally { rmSync(lock, { recursive: true }); }
}
