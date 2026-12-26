// Korean on a Korean system and English everywhere else, because consent needs words the reader understands.
export const korean = () => (process.env.MOONMEM_LANG || Intl.DateTimeFormat().resolvedOptions().locale).toLowerCase().startsWith('ko')
export const tr = (ko:string, en:string) => korean() ? ko : en
