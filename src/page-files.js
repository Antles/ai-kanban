// What counts as a page file: one that changes what somebody sees in a browser. One rule, so that what the board asks of work on pages
// and what the history export counts are the same.
import { matchesAny } from './glob.js';

const PAGE_FILES = ['*.html', '*.css', '*.jsx', '*.tsx', '*.vue', '*.svelte', '**/public/**/*.js'];

export const isPageFile = (file) => matchesAny(file, PAGE_FILES);
