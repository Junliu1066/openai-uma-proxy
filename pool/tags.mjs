import { readTags, validRule } from '../admin/tags.mjs';
import { tagStore } from './health-store.mjs';

// Local calendar days, including days with a daylight-saving transition.
function windowAt(time) {
  const date = new Date(time);
  const day = date.setHours(0, 0, 0, 0);
  const end = date.setDate(date.getDate() + 1);
  return { day, end, fraction: (time - day) / (end - day) };
}

export function tagPolicy(root, now) {
  const store = tagStore(root);
  function snapshot() {
    const rules = new Map();
    for (const tag of readTags(root)) {
      if (tag.rule !== undefined && !validRule(tag.rule)) throw Error('标签规则无效');
      for (const id of tag.members) {
        if (rules.has(id)) throw Error('账号标签重复');
        rules.set(id, tag.rule);
      }
    }
    let counts;
    function eligible(id, rows, time) {
      const rule = rules.get(id);
      if (!rule) return true;
      if (!rule.enabled) return false;
      if (rule.limit === null) return true;
      const { day, fraction } = windowAt(time);
      const entry = rows.find(r => r.id === id && r.day === day);
      if (!entry) return true;
      if (!Number.isSafeInteger(entry.count) || entry.count < 1 || !Number.isFinite(entry.last)) throw Error('标签计数无效');
      if (entry.count >= rule.limit) return false;
      // At most one attempt per time slot. Missed slots never create bursts.
      return rule.priority !== 'trial' ||
        Math.floor(windowAt(entry.last).fraction * rule.limit) < Math.floor(fraction * rule.limit);
    }
    return {
      rank: id => ({ trial: 3, high: 2, normal: 1, low: 0 })[rules.get(id)?.priority ?? 'normal'],
      allows(id) {
        const rule = rules.get(id);
        if (!rule || !rule.enabled || rule.limit === null) return rule?.enabled ?? true;
        return eligible(id, counts ??= store.read(), now());
      },
      restriction(id) {
        if (this.allows(id)) return null;
        const rule = rules.get(id);
        if (!rule.enabled) return { message: '标签已暂停调度', until: null };
        const { day, end, fraction } = windowAt(now());
        const entry = counts.find(r => r.id === id && r.day === day);
        if (!entry) return null;
        if (entry.count >= rule.limit) return { message: '今日标签次数已用完', until: end };
        const next = Math.floor(fraction * rule.limit) + 1;
        return { message: '小量测试本时段次数已用完', until: day + Math.ceil((end - day) * next / rule.limit) };
      },
      charge(id) {
        const rule = rules.get(id);
        if (!rule || !rule.enabled || rule.limit === null) return rule?.enabled ?? true;
        let accepted = false;
        store.change(rows => {
          const last = now(), { day } = windowAt(last);
          const today = rows.filter(r => r.day === day);
          if (!eligible(id, today, last)) return today;
          const entry = today.find(r => r.id === id);
          if (entry) { entry.count++; entry.last = last; }
          else today.push({ id, day, count: 1, last });
          accepted = true;
          return today;
        });
        return accepted;
      },
    };
  }
  return { snapshot };
}
