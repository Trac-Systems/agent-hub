// Apply the saved theme before first paint so there is no flash. (A file, not inline, to keep the CSP strict.)
try { var t = localStorage.getItem('agent-hub.theme'); if (t === 'dark' || t === 'light') document.documentElement.setAttribute('data-theme', t); } catch (e) { /* storage off */ }
