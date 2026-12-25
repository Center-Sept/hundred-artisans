/**
 * CSV 基础工具：字段转义与浏览器下载。审计日志与用量报表共用，
 * 保证两份导出在引号、换行与安全前缀上口径一致。
 */

/**
 * Quotes a single CSV field per RFC 4180. Every field is quoted so commas,
 * newlines and doubled quotes inside values survive spreadsheet import.
 *
 * Spreadsheet apps still evaluate a leading `=`, `+`, `-`, `@`, tab or CR as a
 * formula inside a quoted field, and some trim leading whitespace/newlines
 * first. Audit targets, actor names and JSON detail can contain user-controlled
 * text, so any such prefix gets a leading apostrophe (CWE-1236). The value
 * itself is unchanged for every other reader.
 */
export function csvField(value: string): string {
  const dangerous = /^[\t\r\n]|^\s*[=+\-@]/.test(value)
  const neutralized = dangerous ? `'${value}` : value
  return `"${neutralized.replace(/"/g, '""')}"`
}

/** Downloads CSV text as a UTF-8 file with a BOM so Excel detects the charset. */
export function downloadCsvFile(csv: string, filename: string): void {
  const text = `${String.fromCharCode(0xfeff)}${csv}`
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}
