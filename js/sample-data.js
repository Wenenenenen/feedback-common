/* Impulse Islands — bundled sample.
 *
 * Mirrors samples/impulse-islands.json so the page works when opened straight
 * from disk (file://), where fetch() of the adjacent file is blocked. The
 * importer path is still used whenever the sample is fetched successfully.
 */
(function (root) {
  'use strict';
  const SAMPLE = {
    bodies: [
      { id: 'a', mass: 2, inertia: 3, initial: [0, 0, 0], locked: [] },
      { id: 'b', mass: 1, inertia: 2, initial: [0, 0, 0], locked: [1] },
    ],
    steps: [
      { delta: { a: [2, 0, 0] }, rows: [{ op: 'ge', terms: { a: [-1, 0, 0], b: [1, 0, 0] } }] },
      { delta: { b: [0, 0, 1] }, rows: [] },
    ],
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = SAMPLE;
  else root.SAMPLE_PROJECT = SAMPLE;
})(typeof globalThis !== 'undefined' ? globalThis : this);
