// permissions.inspect: private locations a machine-check app declares it looks at. Plain words for the page and agents.
export const INSPECT_WORDS = Object.freeze({
  ssh: 'your SSH key folder',
  browsers: 'your browser profiles (which extensions are installed)',
  wallets: 'wallet folders and wallet extensions',
  'env-files': '.env files in your projects',
  startup: 'what starts with your computer',
});

export const inspectWords = list => (Array.isArray(list) ? list : []).map(area => INSPECT_WORDS[area]).filter(Boolean);

export const INSPECT_NOTE = list => 'This app declares that it looks at ' + inspectWords(list).join(', ') +
  '. Check that the code only reads there, stores no key or secret value, never sends what it reads over the network, and changes nothing there unless the person asks.';
