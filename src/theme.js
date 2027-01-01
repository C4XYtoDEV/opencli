// One accent at a time: it is the colour of whichever provider is connected.

const dark = { ink: '#f4f4f1', text: '#d6d6d2', muted: '#8d8d88', faint: '#5c5c58', line: '#45453f', strip: '#262624', ok: '#7fbf7f', bad: '#e5746b', warn: '#dcae5a', addBg: '#1d3322', delBg: '#3a2020' };
const light = { ink: '#141412', text: '#2b2b28', muted: '#6c6c66', faint: '#96968f', line: '#c4c4bc', strip: '#ecece7', ok: '#2f7d3b', bad: '#b8352b', warn: '#8f6410', addBg: '#dff2e0', delBg: '#f8dfdc' };

export const theme = { ...dark, dark: true, accent: '#f4f4f1' };

export const setDark = (isDark) => { Object.assign(theme, isDark ? dark : light, { dark: isDark }); };
export const setBackground = ([r, g, b]) => setDark(0.299 * r + 0.587 * g + 0.114 * b < 128);
export const setAccent = (hex) => { theme.accent = hex || theme.ink; };
