// src/lib/repositories/personRepository.ts
// ─────────────────────────────────────────────────────────────────────────────
// Data Layer for People.
// Read and write access to the `public.people` table.
// No business logic.
// Higher layers decide how data is used.
// ─────────────────────────────────────────────────────────────────────────────

import { supabase } from "@/lib/supabaseClient";
import { getOwnedMemoryImagePaths, MEMORY_IMAGES_BUCKET } from "@/lib/storage/memoryImages";
import { MEMORY_AUDIO_BUCKET, ownedMemoryAudioPath } from "@/lib/storage/memoryAudio";
import { listPersonKnowledgeFileValues } from "@/lib/repositories/knowledgeRepository";
import { isMissingStorageCleanup, processMyStorageCleanup } from "@/lib/repositories/storageCleanupRepository";
import type {
  PersonGender,
  PersonRelationCategory,
  PersonRelationKey,
  PersonRow,
} from "./person.types";
import { birthYearFromFullBirthday } from "../birthday/birthdayAge";

function assertValidBirthYear(value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 1 || value > new Date().getFullYear()) {
    throw new Error("[personRepository] invalid birth year");
  }
}

/** A full persisted birthday is authoritative for its calendar year. */
function canonicalBirthYear(birthday: string | undefined, birthYear: number | undefined): number | undefined {
  return birthYearFromFullBirthday(birthday) ?? birthYear;
}

function normalizeBirthdayYear(person: PersonRow): PersonRow {
  const birthdayYear = birthYearFromFullBirthday(person.birthday);
  return birthdayYear === null || person.birth_year === birthdayYear
    ? person
    : { ...person, birth_year: birthdayYear };
}

export const PERSON_SELECT = [
  "id",
  "user_id",
  "name",
  "relationship",
  "relation_label",
  "relation_key",
  "relation_category",
  "birthday",
  "birth_year",
  "notes",
  "phone",
  "email",
  "external_contact_id",
  "contact_source",
  "gender",
  "created_at",
].join(", ");

export interface CreatePersonInput {
  userId: string;
  name: string;
  relationship?: string;
  relationLabel?: string;
  relationKey?: PersonRelationKey | null;
  relationCategory?: PersonRelationCategory | null;
  birthday?: string;
  birthYear?: number;
  phone?: string;
  email?: string;
  externalContactId?: string;
  contactSource?: "manual" | "contacts" | "card" | "link" | "qr" | "invite";
  gender?: PersonGender;
}

export interface UpdatePersonInput {
  personId: string;
  name: string;
  relationship?: string;
  relationLabel?: string;
  relationKey?: PersonRelationKey | null;
  relationCategory?: PersonRelationCategory | null;
  birthday?: string;
  birthYear?: number;
  gender?: PersonGender;
}

/**
 * Fetch all people belonging to a given user.
 * Ordered alphabetically by name.
 */
export async function getPeople(
  userId: string
): Promise<PersonRow[]> {
  const { data, error } = await supabase
    .from("people")
    .select(PERSON_SELECT)
    .eq("user_id", userId)
    .order("name", { ascending: true })
    .returns<PersonRow[]>();

  if (error) {
    throw new Error(
      `[personRepository] getPeople failed: ${error.message}`
    );
  }

  return (data ?? []).map(normalizeBirthdayYear);
}

/**
 * Fetch a single person by id.
 */
export async function getPersonById(
  personId: string
): Promise<PersonRow | null> {
  const { data, error } = await supabase
    .from("people")
    .select(PERSON_SELECT)
    .eq("id", personId)
    .returns<PersonRow[]>()
    .maybeSingle();

  if (error) {
    throw new Error(
      `[personRepository] getPersonById failed: ${error.message}`
    );
  }

  return data ? normalizeBirthdayYear(data) : null;
}

/**
 * Ownership-safe read for route loaders. The explicit user constraint is kept
 * in addition to RLS so person-specific Knowledge is never read first.
 */
export async function getOwnedPersonById(
  userId: string,
  personId: string
): Promise<PersonRow | null> {
  const { data, error } = await supabase
    .from("people")
    .select(PERSON_SELECT)
    .eq("id", personId)
    .eq("user_id", userId)
    .returns<PersonRow[]>()
    .maybeSingle();

  if (error) {
    throw new Error(
      `[personRepository] getOwnedPersonById failed: ${error.message}`
    );
  }

  return data ? normalizeBirthdayYear(data) : null;
}

/**
 * Creates a new person.
 * Pure write operation with no business logic.
 */
export async function createPerson(
  input: CreatePersonInput
): Promise<PersonRow> {
  const birthYear = canonicalBirthYear(input.birthday, input.birthYear);
  assertValidBirthYear(birthYear);
  const { data, error } = await supabase
    .from("people")
    .insert({
      user_id: input.userId,
      name: input.name,
      relationship: input.relationship ?? null,
      relation_label: input.relationLabel ?? input.relationship ?? null,
      relation_key: input.relationKey ?? null,
      relation_category: input.relationCategory ?? null,
      birthday: input.birthday ?? null,
      ...(birthYear === undefined ? {} : { birth_year: birthYear }),
      phone: input.phone ?? null,
      email: input.email ?? null,
      external_contact_id: input.externalContactId ?? null,
      contact_source: input.contactSource ?? "manual",
      gender: input.gender ?? "unspecified",
    })
    .select()
    .returns<PersonRow[]>()
    .single();

  if (error) {
    throw new Error(
      `[personRepository] createPerson failed: ${error.message}`
    );
  }

  return data;
}

export async function updatePerson(
  input: UpdatePersonInput
): Promise<PersonRow> {
  const birthYear = canonicalBirthYear(input.birthday, input.birthYear);
  assertValidBirthYear(birthYear);
  const { data, error } = await supabase
    .from("people")
    .update({
      name: input.name,
      relationship: input.relationship ?? null,
      relation_label: input.relationLabel ?? input.relationship ?? null,
      relation_key: input.relationKey ?? null,
      relation_category: input.relationCategory ?? null,
      birthday: input.birthday ?? null,
      ...(birthYear === undefined ? {} : { birth_year: birthYear }),
      gender: input.gender ?? "unspecified",
    })
    .eq("id", input.personId)
    .select()
    .returns<PersonRow[]>()
    .single();

  if (error) {
    throw new Error(
      `[personRepository] updatePerson failed: ${error.message}`
    );
  }

  return data;
}

/**
 * HD-PRIV-002: deleting a person removes their rows (database cascades and the
 * people_cleanup_owned_data trigger) and the files stored for them. File paths
 * are collected first, from this person's own rows only, and filtered to the
 * caller's own folder; no path is guessed or searched by text. If they cannot
 * be collected, nothing is deleted (the user can retry).
 *
 * HD-PRIV-002b: the person and the exact files to remove are recorded in one
 * transaction (delete_my_person_with_files), then removed from Storage by the
 * owner's session and acknowledged; anything not acknowledged is retried by
 * the next cleanup run. Before that migration exists, the previous behaviour
 * (delete, then best-effort removal) is used.
 */
export async function deletePerson(personId: string): Promise<void> {
  const { data: sessionData } = await supabase.auth.getSession();
  const userId = sessionData.session?.user?.id ?? null;
  const files = userId ? await collectPersonStoragePaths(userId, personId) : null;
  if (userId && !files) {
    throw new Error("[personRepository] deletePerson failed: the person's files could not be listed");
  }
  const list = files ? [
    ...files.symbols.map((path) => ({ bucket: "person-symbols", path })),
    ...files.images.map((path) => ({ bucket: MEMORY_IMAGES_BUCKET, path })),
    ...files.audio.map((path) => ({ bucket: MEMORY_AUDIO_BUCKET, path })),
  ] : [];

  const queued = await supabase.rpc("delete_my_person_with_files", { p_person_id: personId, p_files: list });
  if (!queued.error) {
    await processMyStorageCleanup(supabase);
    return;
  }
  if (!isMissingStorageCleanup(queued.error)) {
    throw new Error(`[personRepository] deletePerson failed: ${queued.error.message}`);
  }

  // Schema without HD-PRIV-002b: previous behaviour.
  const { error } = await supabase.from("people").delete().eq("id", personId);
  if (error) {
    throw new Error(`[personRepository] deletePerson failed: ${error.message}`);
  }
  for (const bucket of ["person-symbols", MEMORY_IMAGES_BUCKET, MEMORY_AUDIO_BUCKET]) {
    const paths = list.filter((file) => file.bucket === bucket).map((file) => file.path);
    if (!paths.length) continue;
    await supabase.storage.from(bucket).remove(paths).catch(() => undefined);
  }
}

/** Retries pending file removals of earlier person deletions (People page). */
export function retryPendingPersonFileCleanup(): Promise<unknown> {
  return processMyStorageCleanup(supabase);
}

async function collectPersonStoragePaths(userId: string, personId: string): Promise<{ symbols: string[]; images: string[]; audio: string[] } | null> {
  try {
    const [symbols, knowledgeFiles] = await Promise.all([
      supabase.from("person_symbols").select("image_path").eq("user_id", userId).eq("person_id", personId),
      listPersonKnowledgeFileValues(supabase, { userId, personId }),
    ]);
    const ownFolder = `${userId}/`;
    const symbolPaths = ((symbols.data ?? []) as Array<{ image_path?: unknown }>)
      .map((row) => (typeof row.image_path === "string" ? row.image_path : ""))
      .filter((path) => path.startsWith(`${ownFolder}${personId}/`));
    const images = getOwnedMemoryImagePaths(knowledgeFiles.images, userId).acceptedPaths;
    const audio = knowledgeFiles.audio
      .map((value) => ownedMemoryAudioPath(value, userId))
      .filter((path): path is string => Boolean(path));
    return { symbols: [...new Set(symbolPaths)], images, audio: [...new Set(audio)] };
  } catch {
    return null;
  }
}
