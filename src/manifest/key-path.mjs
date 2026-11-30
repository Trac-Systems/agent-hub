// Portable data-relative paths shared by manifest validation and the backup format.
export function keyRelativePath(path) {
  return typeof path === 'string' && path.length <= 1024 && path.split('/').every(part =>
    part.length > 0 && part !== '.' && part !== '..' && !/[\\:{}\x00-\x1f\x7f<>|"?*]/.test(part) &&
    !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

export function keyPathTemplate(path) {
  if (typeof path !== 'string') return false;
  return path === '{config}' || keyRelativePath(path.startsWith('{data}/') ? path.slice(7) : path);
}
