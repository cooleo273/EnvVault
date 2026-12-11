// Colors belong to the tokens in apps/web/src/app/globals.css, where each one has
// a light and a dark value and a contrast test. A palette class or a literal in a
// component has neither.

const PALETTE =
  'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose';
const UTILITY =
  'bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|outline|fill|stroke|from|via|to|decoration|divide|shadow|accent|caret|placeholder';

const PALETTE_CLASS = new RegExp(
  `(?:^|[\\s:'"\`])((?:${UTILITY})-(?:white|black|(?:${PALETTE})-\\d{2,3}))(?![\\w-])`,
  'g',
);
const ARBITRARY_COLOR = /[\w-]+-\[(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab)\()[^\]]*\]/g;
const LITERAL_COLOR =
  /^(?:#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|(?:rgba?|hsla?|oklch|oklab)\(.*\))$/;

/** @type {import('eslint').Rule.RuleModule} */
export const noHardcodedColors = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Refuse palette classes and literal colors outside the design tokens',
    },
    schema: [],
    messages: {
      palette:
        "'{{name}}' is a palette class. Use a token class such as bg-surface, text-danger or bg-swatch-red.",
      literal: "'{{name}}' is a literal color. Add or reuse a token in globals.css.",
    },
  },
  create(context) {
    /**
     * @param {import('estree').Node} node
     * @param {string} text
     */
    function check(node, text) {
      for (const match of text.matchAll(PALETTE_CLASS)) {
        context.report({ node, messageId: 'palette', data: { name: match[1] } });
      }
      for (const match of text.matchAll(ARBITRARY_COLOR)) {
        context.report({ node, messageId: 'literal', data: { name: match[0] } });
      }
      const whole = text.trim();
      if (LITERAL_COLOR.test(whole)) {
        context.report({ node, messageId: 'literal', data: { name: whole } });
      }
    }
    return {
      Literal(node) {
        if (typeof node.value === 'string') check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked ?? node.value.raw);
      },
    };
  },
};
