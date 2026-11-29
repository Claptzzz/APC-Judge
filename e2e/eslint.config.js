import juez from '@juez/config/eslint';

export default [
  ...juez,
  { ignores: ['playwright-report/**', 'test-results/**', 'blob-report/**'] },
];
