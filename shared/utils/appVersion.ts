/** 将工具链三段版本转换为两段公开编号，保留历史非零修订号
 * @param version - 内部 SemVer 或公开版本
 * @returns 界面和安装器使用的版本
 */
export const publicAppVersion = (version: string): string =>
  version.replace(/^(\d+)\.(\d+)\.0(?=-|$)/, "$1.$2");

/** 将两段公开编号转换为工具链所需的 SemVer
 * @param version - 公开版本或内部 SemVer
 * @returns 三段 SemVer
 */
export const internalAppVersion = (version: string): string =>
  version.replace(/^(\d+)\.(\d+)(?=-|$)/, "$1.$2.0");
