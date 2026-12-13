export function template(url: string) {
  const parts = new URL(url).pathname.split('/').filter(Boolean)
  if (!parts.length) return '/'
  return `/${[...parts.slice(0, -1), '*'].join('/')}`
}
