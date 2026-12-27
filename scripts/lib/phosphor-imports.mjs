// `@phosphor-icons/react` re-exports about 1,500 icons, each its own module, and the app uses under a hundred. Loading
// the index made up three quarters of the renderer's modules. This points each named import at the icon's own module, a
// path the package exports, so components keep the plain import. An unknown icon name fails to resolve.
const NAMED_IMPORT = /import\s*\{([^}]*)\}\s*from\s*(["'])@phosphor-icons\/react\2/g;

export function splitPhosphorImports(code) {
  return code.replace(NAMED_IMPORT, (statement, names, quote) => {
    const imports = names
      .split(',')
      .map(name => name.trim())
      .filter(Boolean)
      .map(name => `import { ${name} } from ${quote}@phosphor-icons/react/${name.split(/\s/)[0].replace(/Icon$/, '')}${quote}`);
    // Same number of lines, so positions in the rest of the file stay valid without a new source map.
    return imports.join('; ') + '\n'.repeat(statement.split('\n').length - 1);
  });
}

export const phosphorImports = () => ({
  name: 'phosphor-imports',
  enforce: 'pre',
  transform(code, id) {
    if (id.includes('/node_modules/') || !code.includes('@phosphor-icons/react')) return null;
    return { code: splitPhosphorImports(code), map: null };
  },
});
