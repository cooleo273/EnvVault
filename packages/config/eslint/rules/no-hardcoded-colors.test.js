import { RuleTester } from 'eslint';
import { noHardcodedColors } from './no-hardcoded-colors.js';

new RuleTester().run('no-hardcoded-colors', noHardcodedColors, {
  valid: [
    "const a = 'bg-surface text-muted-foreground border-border';",
    "const a = 'border-danger-border bg-danger-subtle text-danger';",
    "const a = 'bg-swatch-red/12 text-swatch-red-text';",
    "const a = 'bg-neutral text-neutral border-neutral-border';",
    "const a = 'hover:bg-accent dark:bg-surface-muted';",
    "const a = 'w-[calc(100%-2rem)] grid-cols-[1fr_auto]';",
    "const href = '#variables';",
    "const a = 'The red-500 series is retired';",
  ],
  invalid: [
    { code: "const a = 'bg-white';", errors: [{ messageId: 'palette' }] },
    { code: "const a = 'p-2 text-gray-500';", errors: [{ messageId: 'palette' }] },
    { code: "const a = 'hover:border-red-300';", errors: [{ messageId: 'palette' }] },
    { code: "const a = 'dark:text-amber-300 bg-amber-500/12';", errors: 2 },
    { code: "const a = 'fill-amber-400';", errors: [{ messageId: 'palette' }] },
    { code: 'const a = `rounded ${b} border-t-slate-200`;', errors: [{ messageId: 'palette' }] },
    { code: "const a = 'bg-neutral-500';", errors: [{ messageId: 'palette' }] },
    { code: "const a = 'bg-[#ff0000]';", errors: [{ messageId: 'literal' }] },
    { code: "const a = 'text-[rgb(0,0,0)]';", errors: [{ messageId: 'literal' }] },
    { code: "const a = '#fcfcfd';", errors: [{ messageId: 'literal' }] },
    { code: "const a = 'rgba(0, 0, 0, 0.5)';", errors: [{ messageId: 'literal' }] },
  ],
});
