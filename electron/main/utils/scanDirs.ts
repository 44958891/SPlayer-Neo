import path from "node:path";

/**
 * 归一化用于比较的目录路径：统一分隔符，Windows 下折叠大小写，裁掉根之外的尾部分隔符
 * @param dir - 原始目录路径
 * @returns 可做相等/相对比较的路径
 */
export const comparableDir = (dir: string): string => {
  let p = path.normalize(dir);
  if (process.platform === "win32") p = p.toLowerCase();
  const root = path.parse(p).root;
  return root + p.slice(root.length).replace(/[\\/]+$/, "");
};

/**
 * 判断两个目录是否互为祖先/后代（归一化后相等不算嵌套）
 * @param a - 目录路径
 * @param b - 目录路径
 * @returns 存在嵌套关系时为 true
 */
export const isNestedDir = (a: string, b: string): boolean => {
  const na = comparableDir(a);
  const nb = comparableDir(b);
  if (na === nb) return false;
  // child 在 parent 内：relative 结果非空、不以 .. 逃逸、也不是跨盘符的绝对路径
  const isInside = (parent: string, child: string): boolean => {
    const rel = path.relative(parent, child);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  return isInside(na, nb) || isInside(nb, na);
};
