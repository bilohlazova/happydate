export type ChatPersonResolutionStatus = "none" | "resolved" | "ambiguous";

export type ChatPersonResolution = {
  status: ChatPersonResolutionStatus;
  personId: string | null;
  matchedBy: "current" | "name" | "relation" | null;
};

export type ResolveChatPersonInput = {
  userMessage: string;
  people: Array<{
    id: string;
    name: string;
    relation?: string | null;
    gender?: "female" | "male" | "other" | null;
  }>;
  currentPersonId?: string | null;
};

const NONE: ChatPersonResolution = {
  status: "none",
  personId: null,
  matchedBy: null,
};

function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{Letter}\p{Number}\s-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(value: string): string[] {
  return normalize(value).split(" ").filter(Boolean);
}

function containsTokenSequence(haystack: string[], needle: string[]): boolean {
  if (!needle.length || needle.length > haystack.length) return false;
  for (let index = 0; index <= haystack.length - needle.length; index += 1) {
    if (needle.every((part, offset) => haystack[index + offset] === part)) return true;
  }
  return false;
}

function uniqueValues(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function isCyrillic(value: string): boolean {
  return /[\u0400-\u04ff]/u.test(value);
}

function ukrainianFirstNameForms(firstName: string): string[] {
  const name = normalize(firstName);
  if (!name) return [];
  const forms = new Set<string>();

  if (isCyrillic(name)) {
    // Ukrainian and Russian case forms.
    if (name.endsWith("ія")) {
      const stem = name.slice(0, -2);
      for (const ending of ["ії", "ією", "іє", "ію", "ии", "ией", "ие", "ию"]) forms.add(`${stem}${ending}`);
    } else if (name.endsWith("ій")) {
      const stem = name.slice(0, -1);
      for (const ending of ["я", "ю", "єм", "ем"]) forms.add(`${stem}${ending}`);
    } else if (name.endsWith("я")) {
      const stem = name.slice(0, -1);
      for (const ending of ["і", "ю", "ею", "е", "ей", "и"]) forms.add(`${stem}${ending}`);
    } else if (name.endsWith("а")) {
      const stem = name.slice(0, -1);
      for (const ending of ["и", "і", "ою", "о", "у", "ы", "е", "ой"]) forms.add(`${stem}${ending}`);
    } else if (name.endsWith("о")) {
      // Петро → Петра, Петру, Петрові, Петром
      const stem = name.slice(0, -1);
      for (const ending of ["а", "у", "ові", "ом"]) forms.add(`${stem}${ending}`);
    } else if (name.endsWith("ь")) {
      // Игорь → Игоря, Игорю, Игорем
      const stem = name.slice(0, -1);
      for (const ending of ["я", "ю", "ем", "і", "еві"]) forms.add(`${stem}${ending}`);
    } else if (/[бвгґджзклмнпрстфхцчшщ]$/u.test(name)) {
      // Олег → Олега, Олегу, Олегові, Олегом; Ігор → Ігоря, Ігорю, Ігорем
      for (const ending of ["а", "у", "ові", "ом", "е", "я", "ю", "ем", "еві"]) forms.add(`${name}${ending}`);
    }
  } else if (/^[\p{Script=Latin}]+$/u.test(name)) {
    // Polish (and German genitive -s): Anna → Anny, Annie, Annę, Anną; Kasia → Kasi; Piotr → Piotra, Piotrowi.
    forms.add(`${name}s`);
    if (name.endsWith("a")) {
      const stem = name.slice(0, -1);
      for (const ending of ["y", "i", "ie", "ę", "ą", "o", "e"]) forms.add(`${stem}${ending}`);
      if (stem.endsWith("i")) forms.add(stem);
    } else if (/[bcdfghjklłmnprstwzż]$/u.test(name)) {
      for (const ending of ["a", "owi", "em", "ie", "u"]) forms.add(`${name}${ending}`);
    }
  }

  forms.delete(name);
  return [...forms].filter((form) => form.length >= 3);
}

function ukrainianSurnameForms(lastName: string): string[] {
  const name = normalize(lastName);
  if (!name || !isCyrillic(name)) return [];

  const forms = new Set<string>();

  if (name.endsWith("енко") || name.endsWith("ко")) {
    forms.add(`${name.slice(0, -1)}а`);
  } else if (name.endsWith("ія")) {
    const stem = name.slice(0, -2);
    forms.add(`${stem}ії`);
    forms.add(`${stem}ією`);
  } else if (name.endsWith("а")) {
    const stem = name.slice(0, -1);
    forms.add(`${stem}и`);
    forms.add(`${stem}і`);
    forms.add(`${stem}ою`);
  } else if (name.endsWith("ий")) {
    const stem = name.slice(0, -2);
    forms.add(`${stem}ого`);
    forms.add(`${stem}ому`);
    forms.add(`${stem}им`);
  } else if (/[бвгґджзклмнпрстфхцчшщ]$/u.test(name)) {
    forms.add(`${name}а`);
    forms.add(`${name}у`);
    forms.add(`${name}ом`);
    forms.add(`${name}і`);
  }

  forms.delete(name);
  return [...forms];
}

function ukrainianInflectedFirstNameMatches(
  messageTokens: string[],
  people: ResolveChatPersonInput["people"],
): ResolveChatPersonInput["people"] {
  const matches = people.filter((person) => {
    const [firstName] = tokens(person.name);
    const forms = ukrainianFirstNameForms(firstName ?? "");
    return forms.some((form) => messageTokens.includes(form));
  });
  const matchedIds = new Set(matches.map((person) => person.id));
  return people.filter((person) => matchedIds.has(person.id));
}

function ukrainianInflectedFullNameMatches(
  messageTokens: string[],
  people: ResolveChatPersonInput["people"],
): ResolveChatPersonInput["people"] {
  const matches = people.filter((person) => {
    const nameTokens = tokens(person.name);
    if (nameTokens.length < 2) return false;
    const [firstName, lastName] = nameTokens;
    const firstForms = uniqueValues([firstName, ...ukrainianFirstNameForms(firstName)]);
    const lastForms = uniqueValues([lastName, ...ukrainianSurnameForms(lastName)]);
    return firstForms.some((firstForm) =>
      lastForms.some((lastForm) => containsTokenSequence(messageTokens, [firstForm, lastForm])),
    );
  });
  const matchedIds = new Set(matches.map((person) => person.id));
  return people.filter((person) => matchedIds.has(person.id));
}

/**
 * People carry a canonical relation KEY ("parent", "spouse"...), while users
 * write the word in their own language and case ("для мами", "dla mamy",
 * "for my mom"). Without this table "мама" never matched "parent", so no
 * gift chat about a mother was ever attributed to her (ISSUE-02: 25 of 25
 * production turns were stored with no person). Only unambiguous kinship words
 * are listed; friends/family/work stay label-based to avoid wrong attribution.
 * Gendered forms only match a person of that gender (or of unknown gender).
 */
type RelationWordForms = { female?: readonly string[]; male?: readonly string[]; any?: readonly string[] };
const RELATION_WORDS: Record<string, RelationWordForms> = {
  parent: {
    female: [
      "мама", "мами", "мамі", "маму", "мамою", "мамо", "мамусі", "мамуся", "мамусю", "мамочки", "мамочці", "матері", "мати", "матір", "неньки",
      "mama", "mamy", "mamie", "mamę", "mame", "mamą", "mamo", "mamusi", "mamusia", "mamusię", "matka", "matki", "matce", "matkę", "matke",
      "mom", "moms", "mum", "mums", "mommy", "mummy", "mother", "mothers", "mutter", "mutti", "mama's", "mom's", "mum's", "mother's",
      "мать", "маме", "мамы", "мамой", "мамочке", "мамочку",
    ],
    male: [
      "тато", "тата", "татові", "тату", "татом", "татка", "татусь", "татуся", "батько", "батька", "батькові", "батьку", "батьком",
      "tata", "taty", "tacie", "tatę", "tate", "tatą", "tato", "tatusia", "ojciec", "ojca", "ojcu", "ojcem",
      "dad", "dads", "daddy", "father", "fathers", "vater", "vati", "papa", "dad's", "father's",
      "папа", "папы", "папе", "папу", "папой", "отец", "отца", "отцу", "отцом",
    ],
    any: ["батьків", "батькам", "rodziców", "rodzicom", "parents", "eltern", "родителей", "родителям"],
  },
  child: {
    female: ["донька", "доньки", "доньці", "доньку", "донечки", "донечці", "дочка", "дочки", "дочці", "córka", "córki", "córce", "córkę", "corka", "corki", "daughter", "tochter", "дочь", "дочери", "дочку", "дочке"],
    male: ["син", "сина", "синові", "сину", "синочка", "syn", "syna", "synowi", "synka", "son", "sohn", "сын", "сына", "сыну", "сынa"],
  },
  sibling: {
    female: ["сестра", "сестри", "сестрі", "сестру", "сестричці", "siostra", "siostry", "siostrze", "siostrę", "siostre", "sister", "schwester", "сестры", "сестре"],
    male: ["брат", "брата", "братові", "брату", "братика", "brat", "brata", "bratu", "brother", "bruder", "брату"],
  },
  spouse: {
    female: ["дружина", "дружини", "дружині", "дружину", "żona", "żony", "żonie", "żonę", "zona", "zony", "zonie", "wife", "ehefrau", "жена", "жены", "жене", "жену"],
    male: ["чоловіка", "чоловікові", "чоловіку", "mąż", "męża", "mężowi", "maz", "meza", "husband", "ehemann", "муж", "мужа", "мужу"],
  },
  partner: {
    female: ["партнерка", "партнерки", "партнерці", "партнерку", "partnerka", "partnerki", "partnerce", "partnerkę", "girlfriend", "partnerin"],
    male: ["партнер", "партнера", "партнерові", "partnera", "partnerowi", "boyfriend"],
    any: ["partner"],
  },
};

function relationWordsFor(relation: string, gender: "female" | "male" | "other" | null | undefined): Set<string> {
  const forms = RELATION_WORDS[relation];
  if (!forms) return new Set();
  const words = [
    ...(forms.any ?? []),
    ...(gender !== "male" ? forms.female ?? [] : []),
    ...(gender !== "female" ? forms.male ?? [] : []),
  ];
  return new Set(words.map((word) => normalize(word)).filter(Boolean));
}

function relationWordMatches(
  messageTokens: string[],
  people: ResolveChatPersonInput["people"],
): ResolveChatPersonInput["people"] {
  return people.filter((person) => {
    if (!person.relation) return false;
    const words = relationWordsFor(person.relation, person.gender);
    return words.size > 0 && messageTokens.some((token) => words.has(token));
  });
}

function relationTokenMatches(messageToken: string, relationToken: string): boolean {
  if (messageToken === relationToken) return true;
  return relationToken.length >= 4 && messageToken === `${relationToken}а`;
}

function containsRelationSequence(haystack: string[], needle: string[]): boolean {
  if (!needle.length || needle.length > haystack.length) return false;
  for (let index = 0; index <= haystack.length - needle.length; index += 1) {
    if (needle.every((part, offset) => relationTokenMatches(haystack[index + offset], part))) {
      return true;
    }
  }
  return false;
}

function fullNameMatches(
  messageTokens: string[],
  people: ResolveChatPersonInput["people"],
): ResolveChatPersonInput["people"] {
  return people.filter((person) => {
    const nameTokens = tokens(person.name);
    return nameTokens.length > 1 && containsTokenSequence(messageTokens, nameTokens);
  });
}

function firstNameMatches(
  messageTokens: string[],
  people: ResolveChatPersonInput["people"],
): ResolveChatPersonInput["people"] {
  const matches = people.filter((person) => {
    const [firstName] = tokens(person.name);
    return Boolean(firstName) && messageTokens.includes(firstName);
  });
  const matchedIds = new Set(matches.map((person) => person.id));
  return people.filter((person) => matchedIds.has(person.id));
}

function relationMatches(
  messageTokens: string[],
  people: ResolveChatPersonInput["people"],
): ResolveChatPersonInput["people"] {
  return people.filter((person) => {
    if (!person.relation) return false;
    const relationTokens = tokens(person.relation);
    return relationTokens.length > 0 && containsRelationSequence(messageTokens, relationTokens);
  });
}

function uniqueResolution(
  matches: ResolveChatPersonInput["people"],
  matchedBy: ChatPersonResolution["matchedBy"],
): ChatPersonResolution | null {
  const ids = [...new Set(matches.map((person) => person.id))];
  if (ids.length === 1) {
    return { status: "resolved", personId: ids[0], matchedBy };
  }
  if (ids.length > 1) {
    return { status: "ambiguous", personId: null, matchedBy };
  }
  return null;
}

export function resolveChatPerson({
  userMessage,
  people,
  currentPersonId = null,
}: ResolveChatPersonInput): ChatPersonResolution {
  const messageTokens = tokens(userMessage);
  if (!messageTokens.length || !people.length) return NONE;

  const fullName = uniqueResolution(fullNameMatches(messageTokens, people), "name");
  if (fullName) return fullName;

  const firstName = uniqueResolution(firstNameMatches(messageTokens, people), "name");
  if (firstName) return firstName;

  const inflectedFullName = uniqueResolution(
    ukrainianInflectedFullNameMatches(messageTokens, people),
    "name",
  );
  if (inflectedFullName) return inflectedFullName;

  const inflectedFirstName = uniqueResolution(
    ukrainianInflectedFirstNameMatches(messageTokens, people),
    "name",
  );
  if (inflectedFirstName) return inflectedFirstName;

  const relationCandidates = [...relationMatches(messageTokens, people), ...relationWordMatches(messageTokens, people)];
  const relation = uniqueResolution(relationCandidates, "relation");
  if (relation) return relation;

  if (currentPersonId && people.some((person) => person.id === currentPersonId)) {
    return { status: "resolved", personId: currentPersonId, matchedBy: "current" };
  }

  return NONE;
}

export const chatPersonTestUtils = {
  normalize,
  tokens,
  ukrainianFirstNameForms,
  ukrainianSurnameForms,
};
