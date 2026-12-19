import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AdminError } from '../runtime/error.mjs';

function invalid(message) {
  throw new AdminError(400, 'invalid_credentials', message);
}

function decode(secret, prefix = '') {
  const value = secret.toUpperCase().replace(/\s/g, '');
  const chars = value.replace(/=+$/, '');
  const padding = (8 - chars.length % 8) % 8;
  if (!/^[A-Z2-7]+$/.test(chars) || ![0,2,4,5,7].includes(chars.length % 8)
      || (value !== chars && value !== chars + '='.repeat(padding))) {
    invalid(prefix + '请填写有效的 Base32 密钥。');
  }
  const bytes = [];
  let bits = 0, buffer = 0;
  for (const char of chars) {
    buffer = (buffer << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 255);
    }
  }
  if (buffer & ((1 << bits) - 1)) invalid(prefix + '密钥末尾无效。');
  return Buffer.from(bytes);
}

function code(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac('sha1', decode(secret)).update(counter).digest();
  const number = hash.readUInt32BE(hash[19] & 15) & 0x7fffffff;
  return String(number % 1000000).padStart(6, '0');
}

function entry(id, email, password, secret, used, prefix = '') {
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email.trim())
      || typeof password !== 'string' || !password || typeof secret !== 'string') {
    invalid(prefix + '请检查邮箱、密码和密钥。');
  }
  email = email.trim();
  decode(secret, prefix);
  if (used.has(email.toLowerCase())) invalid(prefix + '邮箱重复，请编辑已有记录。');
  used.add(email.toLowerCase());
  return { id, email, password, secret };
}

const spaces = /[^\S\t\r\n]+/g;
const dashes = /[-－—–―−]{2,}|[—–―−]/g;
const separators = [
  dashes,
  /[|｜]/g,
  /[,，]/g,
  /\t+/g,
  spaces,
];

function parseLine(line, prefix) {
  if (line.trimStart().startsWith('[')) {
    const message = prefix + '请用一行 JSON 数组填写三个字符串：["邮箱","密码","2FA 密钥"]。';
    let fields;
    try { fields = JSON.parse(line); }
    catch { invalid(message); }
    if (!Array.isArray(fields) || fields.length !== 3 || fields.some(value => typeof value !== 'string')) {
      invalid(message);
    }
    const [email, password, secret] = fields;
    return { email, password, secret, prefix, explicit: true };
  }
  const at = line.indexOf('@');
  if (at < 1) invalid(prefix + '未识别到邮箱。');
  const domainAndRest = line.slice(at + 1);
  for (const separator of separators) {
    const matches = [...domainAndRest.matchAll(separator)];
    if (matches.length < 2) continue;
    const first = matches[0], last = matches.at(-1);
    const email = line.slice(0, at + 1 + first.index).trim();
    if (!/^[^\s@]+@[^\s@,，|｜]+$/.test(email)) continue;
    // Equal legacy runs (e.g. ----) cannot distinguish a delimiter from
    // --- plus a password dash on both sides. JSON preserves those exactly.
    if (separator === dashes && (first[0] !== last[0] || first[0].length > 4)) {
      invalid(prefix + '横线分隔不明确，请改用竖线或 JSON 数组保留密码首尾的横线。');
    }
    if (separator === spaces && matches.length !== 2) {
      invalid(prefix + '空格分隔不明确，请改用竖线分隔三个字段。');
    }
    let password = domainAndRest.slice(first.index + first[0].length, last.index);
    // The original format preserves even leading and trailing password spaces.
    const original = first[0] === '---' && last[0] === '---'
      && !/\s$/.test(domainAndRest.slice(0, first.index));
    if (!original) password = password.trim();
    if (!password) invalid(prefix + '缺少密码。');
    return { email, password, secret:domainAndRest.slice(last.index + last[0].length), prefix };
  }
  invalid(prefix + '无法区分邮箱、密码和密钥，请用竖线分隔三个字段。');
}

function importRows(lines, rows, used) {
  let current;
  function finish() {
    if (!current) return;
    const { email, password, secret, prefix } = current;
    if (!secret.trim()) invalid(prefix + '缺少 2FA 密钥。');
    rows.push(entry(randomUUID(), email, password, secret, used, prefix));
  }
  for (const [index, line] of lines.split(/\r\n?|\n/).entries()) {
    if (!line.trim()) continue;
    const prefix = '第 ' + (index + 1) + ' 行：';
    if (current && !current.explicit && !line.includes('@') && !line.trimStart().startsWith('[')) {
      if (!/^[a-z2-7\s=]+$/i.test(line)) invalid(prefix + '无法识别账号或密钥续行。');
      current.secret += line;
      current.prefix = prefix;
      continue;
    }
    finish();
    current = parseLine(line, prefix);
  }
  finish();
}

function change(rows, input) {
  const used = new Set(rows.filter(row => input.action !== 'edit' || row.id !== input.id)
    .map(row => row.email.toLowerCase()));
  if (input.action === 'import') {
    if (typeof input.lines !== 'string' || !input.lines.trim()) invalid('请粘贴账号。');
    importRows(input.lines, rows, used);
    return;
  }
  const index = rows.findIndex(row => row.id === input.id);
  if (index < 0) invalid('记录已失效，请刷新。');
  const row = rows[index];
  if (input.action === 'delete') rows.splice(index, 1);
  else if (input.action === 'edit') {
    rows[index] = entry(row.id, input.email, input.password === '' ? row.password : input.password,
      input.secret === '' ? row.secret : input.secret, used);
  } else invalid('未知操作。');
}

function read(path) {
  try { return readFileSync(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function credentials(root, input, now) {
  const file = join(root, 'credentials.enc');
  const keyPath = join(root, 'credentials.key');
  const lock = file + '.lock';
  const writing = !['list', 'password'].includes(input.action);
  if (writing) {
    try { writeFileSync(lock, '', { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw new AdminError(409, 'vault_busy', '账号文件正在写入，请稍后重试。');
    }
  }
  try {
    const data = read(file);
    let key = read(keyPath);
    let vault = { revision: '', rows: [] };
    if (data) {
      if (!key) invalid('缺少加密密钥，请恢复原密钥文件。');
      const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      cipher.setAuthTag(data.subarray(12, 28));
      vault = JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString());
    }
    if (input.action !== 'list' && input.revision !== vault.revision) {
      throw new AdminError(409, 'vault_changed', '账号已变化，请刷新列表后重试。');
    }
    if (input.action === 'password') {
      const row = vault.rows.find(item => item.id === input.id);
      if (!row) invalid('找不到账号。');
      return { password: row.password };
    }
    if (writing) {
      change(vault.rows, input);
      vault.revision = randomUUID();
      if (!key) {
        key = randomBytes(32);
        writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 });
      }
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(vault)), cipher.final()]);
      const temp = file + '.' + vault.revision;
      try {
        writeFileSync(temp, Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { flag: 'wx', mode: 0o600 });
        renameSync(temp, file);
      } finally { rmSync(temp, { force: true }); }
    }
    const step = Math.floor(now() / 30000);
    return { revision: vault.revision, expires: (step + 1) * 30000,
      rows: vault.rows.map(({ id, email, secret }) => ({ id, email, code: code(secret, step) })) };
  } finally {
    if (writing) rmSync(lock, { force: true });
  }
}
