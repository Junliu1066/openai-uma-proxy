import assert from 'node:assert/strict';
import test from 'node:test';
import { historyRouteLabel } from './web/dashboard.js';

test('区分旧绑定无身份、匹配失败、冲突和暂时不可读，不重判旧历史', () => {
  for (const [reason,label] of [
    ['reply/owner_legacy','回复匹配 · 旧绑定没有身份记录'],
    ['tool/owner_missing','工具关联 · 没有找到续接记录'],
    ['owner_ambiguous','无法唯一匹配续接记录'],
    ['owner_changed','续接身份与原记录不符'],
    ['owner_unavailable','暂时无法读取账号身份'],
    ['missing_parent','旧记录未区分归属原因'],
    [null,'—'],
  ]) assert.deepEqual(historyRouteLabel(reason), { inferred: Boolean(reason?.includes('/')), label });
});
