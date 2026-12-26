// Words that are the name or key of another project of the board, and that mean something else in this one: "calendar" in the code of a project that
// has nothing to do with the one called Calendar (KB-222). The look-through before a push (private.js) can't tell, and a list of everyday words never
// covers all of them. So an agent may say it when it hands in work, and once another one has accepted that, the project's setting ordinary_words has
// the word and rounds leave it alone. A person can take it off again. It never works for a key, a token or the home folder.
import { isSecret, namesAnother, plainWord } from './private.js';
import { ApiError, list, now, text } from './validate.js';

const MAX_WORDS = 500;
const MAX_AT_ONCE = 50;

export function readWords(value, max = MAX_WORDS) {
  const words = new Map();
  for (const v of list(value, 'ordinary_words', max)) {
    const word = text(v, 'ordinary_words', { max: 100, required: true }).replace(/\s+/g, ' ');
    if (plainWord(word) && !words.has(plainWord(word))) words.set(plainWord(word), word);
  }
  return [...words.values()];
}

export class OrdinaryWords {
  constructor(kanban) {
    this.kanban = kanban;
  }

  // The words that come with a submission, or null. Only those that a round is stopped by: anything else has nothing to agree to.
  read(row, input) {
    const words = readWords(input.ordinary_words, MAX_AT_ONCE);
    if (!words.length) return null;
    const known = new Set(this.kanban.settingsFor(row.project_id).ordinary_words.map(plainWord));
    const fresh = words.filter((word) => !known.has(plainWord(word)));
    const about = this.kanban.rounds.others(row.project_id);
    // A folder that only the runner's machine knows: nobody here can tell whether the word is its name. The reviewer sees where it stands, and any other
    // word changes nothing.
    const folder = this.kanban.rounds.foundFolder(row.project_id);
    const at = fresh.findIndex((word) => !namesAnother(word, about) && !(folder && !isSecret(word)));
    if (at !== -1) {
      // Not repeated: it could be a key.
      throw new ApiError(
        400,
        `Number ${at + 1} of these ordinary_words isn't what a round is stopped by. Each is the name, the key or the folder of another project on this board, by itself, without what it is joined to, and as the file has it ("calendar", "utf-8"), where it means something else here. ` +
          'A key, a token or a path in the home folder can never be one: take it out of the files.',
      );
    }
    return fresh.length ? fresh : null;
  }

  // Another agent, or a person, has accepted the work that came with these words: with a verdict, or by moving it to Done. In a tx.
  agreed(row, handoff, by) {
    const project = this.kanban.q('SELECT * FROM projects WHERE id = ?').get(row.project_id);
    const { ordinary_words: before } = this.kanban.settingsFor(project.id);
    const known = new Set(before.map(plainWord));
    const words = (handoff.ordinary_words ?? []).filter((word) => !known.has(plainWord(word)));
    if (!words.length) return;
    const next = this.kanban.settingsPatch(JSON.parse(project.settings), { ordinary_words: readWords([...before, ...words], MAX_WORDS + MAX_AT_ONCE).slice(-MAX_WORDS) }, project);
    this.kanban.q('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), now(), project.id);
    this.kanban.log(project.id, row.id, `${project.key}-${row.number}`, by, 'ordinary_words_agreed', { words, said_by: handoff.submitted_by });
  }
}

const quoted = (words) => words.map((w) => `"${w}"`).join(', ');

// What accepting such work means, for whoever reviews it.
export const wordsNote = (words) =>
  `It says that ${quoted(words)} ${words.length === 1 ? "is only a word in this project and doesn't mean" : "are only words in this project and don't mean"} the other project of that name. Once it is accepted, rounds publish ${words.length === 1 ? 'it' : 'them'} wherever ${words.length === 1 ? 'it stands' : 'they stand'}.`;
