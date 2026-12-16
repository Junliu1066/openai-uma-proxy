// Version 1: the index is persisted. Keep these questions and their order stable.
const families = [
  n => [`队列由 ${n + 7} 人组成。小何前面有 ${n - 1} 人，小何后面有多少人？`, 7],
  n => [`把 ${n + 8} 个不同顶点围成一个凸多边形。两两连接顶点，不计边，共多少条对角线？`, (n + 8) * (n + 5) / 2],
  n => [`有 ${n + 10} 个连续整数，最小值是 ${n + 3}。最大值与最小值之和是多少？`, 3 * n + 15],
  n => [`手头有 ${n + 9} 枚 2 元硬币和 ${n + 1} 枚 5 元硬币。换成 10 元纸币后，不能换成整张纸币的余款是多少元？`, (7 * n + 23) % 10],
  n => [`书架一共有 ${n + 5} 层，每层起初有 ${n + 2} 本书。从其中三层各取走两本。现在书架上有多少本书？`, (n + 5) * (n + 2) - 6],
  n => [`从星期二起算，经过 ${n * 3 + 2} 天后是星期几？以星期一为 1、星期日为 7。`, (n * 3 + 3) % 7 + 1],
  n => [`长度为 ${n + 12} 的队列中，编号从 1 起。依次移除所有原编号能被 3 整除的人。还有多少人？`, n + 12 - Math.floor((n + 12) / 3)],
  n => [`甲每分钟做 ${n + 4} 个零件，乙每分钟比甲少做 3 个。两人各做 7 分钟后，合计做了多少个？`, (2 * n + 5) * 7],
  n => [`一个整数除以 ${n + 9} 得到商 8、余数 4，它减去除数等于多少？`, (n + 9) * 7 + 4],
  n => [`一份清单有 ${n + 10} 个偶数。每个数都加 1，然后删掉任意 5 个。最后还剩多少个奇数？`, n + 5],
];

export const teamQuestions = Object.freeze(Array.from({ length: 200 }, (_, index) => {
  const [text, expected] = families[index % families.length](1 + Math.floor(index / families.length));
  return Object.freeze({ text: `不用工具，只回答一个十进制整数。${text}`, expected });
}));
