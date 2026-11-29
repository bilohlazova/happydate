"use client";

import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
import { Pencil, Trash2, X } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { logOperationalError } from "@/lib/observability/safeLogger";
import { BirthdayAgeFields } from "@/components/people/BirthdayAgeFields";
import { birthYearFromFullBirthday } from "@/lib/birthday/birthdayAge";

import PersonCard from "@/components/people/PersonCard";
import { ActivePeopleFilters } from "@/components/people/ActivePeopleFilters";
import { GenderSelectField } from "@/components/people/GenderSelectField";
import {
  HappyRecommendationCard,
  type HappyRecommendation,
} from "@/components/people/HappyRecommendationCard";
import { PeopleFilterSheet } from "@/components/people/PeopleFilterSheet";
import { PeopleHeader } from "@/components/people/PeopleHeader";
import { PeopleSearch } from "@/components/people/PeopleSearch";
import { PeopleSummaryCard } from "@/components/people/PeopleSummaryCard";
import { AddPersonMenu } from "@/components/people/AddPersonMenu";
import { RelationPickerField } from "@/components/people/RelationPickerField";
import {
  getPersonRelationKey,
  getPersonRelationLabel,
  getRelationCategoryForKey,
  getRelationLabel,
  type RelationCategory,
} from "@/components/people/peopleRelations";
import {
  DEFAULT_PEOPLE_FILTERS,
  filterPeople,
  getActiveFilterCount,
  getDaysUntilBirthday,
  sortPeople,
  type PeopleFilters,
} from "@/components/people/peopleFilters";
import type { PeoplePageViewModel, PersonListItemViewModel } from "@/lib/people/peopleData.types";
import type {
  PersonGender,
  PersonRelationKey,
  PersonRow,
} from "@/lib/repositories/person.types";
import {
  deletePerson,
  retryPendingPersonFileCleanup,
  updatePerson,
} from "@/lib/repositories/personRepository";
import { MobileUI } from "@/lib/theme/mobile";
import type { AppLocale } from "@/i18n/config";

const COLLAPSE_THRESHOLD = 10;
const COLLAPSED_VISIBLE_COUNT = 10;

interface PeoplePageContentProps {
  loading: boolean;
  viewModel: PeoplePageViewModel | null;
  onPersonUpdated: () => void | Promise<void>;
  onPersonDeleted: (personId: string) => void | Promise<void>;
}

interface PersonListItem {
  person: PersonRow;
  tags: string[];
  memoriesCount: number;
  nextDateLabel: string | null;
  daysUntilNextDate: number | null;
  searchText: string;
}

export function PeoplePageContent({
  loading,
  viewModel,
  onPersonUpdated,
  onPersonDeleted,
}: PeoplePageContentProps) {
  const t = useTranslations("people");
  const locale = useLocale() as AppLocale;
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [compactChrome, setCompactChrome] = useState(false);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [appliedFilters, setAppliedFilters] = useState<PeopleFilters>(
    DEFAULT_PEOPLE_FILTERS
  );
  const [draftFilters, setDraftFilters] = useState<PeopleFilters>(
    DEFAULT_PEOPLE_FILTERS
  );
  const [actionPerson, setActionPerson] = useState<PersonRow | null>(null);

  // HD-PRIV-002b: finish removing files of people deleted earlier (bounded, idempotent).
  useEffect(() => {
    void retryPendingPersonFileCleanup().catch(() => undefined);
  }, []);

  useEffect(() => {
    function updateCompactChrome() {
      setCompactChrome(window.scrollY > 72);
    }

    updateCompactChrome();
    window.addEventListener("scroll", updateCompactChrome, { passive: true });

    return () => window.removeEventListener("scroll", updateCompactChrome);
  }, []);

  const peopleViewModels = useMemo(
    () => (viewModel?.people ?? []).map((item) => adaptPersonListItem(item, locale)),
    [locale, viewModel]
  );
  const recommendation = useMemo(
    () => buildRecommendation(viewModel),
    [viewModel]
  );

  const filteredPeople = useMemo(() => {
    const filtered = filterPeople(peopleViewModels, query, appliedFilters);

    return sortPeople(filtered, appliedFilters.sort);
  }, [appliedFilters, peopleViewModels, query]);

  const draftResultCount = useMemo(
    () => filterPeople(peopleViewModels, query, draftFilters).length,
    [draftFilters, peopleViewModels, query]
  );

  const birthdaysThisWeek = peopleViewModels.filter(
    (item) =>
      typeof item.daysUntilNextDate === "number" &&
      item.daysUntilNextDate <= 7
  ).length;

  const waitingForContact = Math.max(
    0,
    peopleViewModels.length -
      peopleViewModels.filter((item) => item.memoriesCount > 0).length
  );
  const alphabetItems = useMemo(
    () => getAlphabetItems(filteredPeople),
    [filteredPeople]
  );
  const activeFilterCount = getActiveFilterCount(appliedFilters);

  return (
    <main className={`people-page ${MobileUI.screen} ${MobileUI.contentBottom}`}>
      <div className="people-page__container mx-auto flex w-full flex-col gap-5 px-4 sm:px-6 lg:px-8">
        <PeopleHeader />

        <div
          className={`people-overview grid gap-3 overflow-hidden transition-all duration-300 lg:grid-cols-[0.9fr_1.1fr] ${
            compactChrome
              ? "max-h-0 -translate-y-1 opacity-0"
              : "max-h-[28rem] translate-y-0 opacity-100 lg:max-h-52"
          }`}
          aria-hidden={compactChrome}
        >
          <PeopleSummaryCard
            peopleCount={viewModel?.summary.peopleCount ?? 0}
            birthdaysThisWeek={viewModel?.summary.birthdaysThisWeek ?? birthdaysThisWeek}
            waitingForContact={waitingForContact}
          />

          <HappyRecommendationCard recommendation={recommendation} />
        </div>

        <div className="people-search-dock sticky top-[calc(env(safe-area-inset-top)+4.4rem)] z-20 -mx-4 px-4 py-2 backdrop-blur sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8">
          <PeopleSearch
            value={query}
            onChange={setQuery}
            onFilterClick={() => {
              setDraftFilters(appliedFilters);
              setFilterSheetOpen(true);
            }}
            activeFilterCount={activeFilterCount}
          />
        </div>

        <ActivePeopleFilters
          filters={appliedFilters}
          onChange={setAppliedFilters}
        />

        <PeopleList
          loading={loading}
          peopleCount={viewModel?.summary.peopleCount ?? 0}
          filteredPeople={filteredPeople}
          query={query}
          appliedFilters={appliedFilters}
          expanded={expanded}
          onExpandedChange={setExpanded}
          onClearFilters={() => setAppliedFilters(DEFAULT_PEOPLE_FILTERS)}
          onClearSearch={() => setQuery("")}
          onPersonAction={setActionPerson}
          t={t}
        />

        {appliedFilters.sort === "az" && (
          <PeopleAlphabetIndex items={alphabetItems} label={t("accessibility.alphabet")} />
        )}

        <PeopleFilterSheet
          open={filterSheetOpen}
          draftFilters={draftFilters}
          resultCount={draftResultCount}
          onDraftChange={setDraftFilters}
          onApply={() => {
            setAppliedFilters(draftFilters);
            setFilterSheetOpen(false);
          }}
          onClose={() => setFilterSheetOpen(false)}
        />

        <PersonActionsSheet
          person={actionPerson}
          onClose={() => setActionPerson(null)}
          onUpdated={() => {
            void onPersonUpdated();
            setActionPerson(null);
          }}
          onDeleted={(personId) => {
            void onPersonDeleted(personId);
            setActionPerson(null);
          }}
        />
      </div>
    </main>
  );
}

function adaptPersonListItem(
  item: PersonListItemViewModel,
  locale: AppLocale
): PersonListItem {
  const person: PersonRow = {
    id: item.id,
    user_id: "",
    name: item.name,
    relationship: item.relationship,
    relation_label: item.relationLabel,
    relation_key: item.relationKey,
    relation_category: item.relationCategory,
    birthday: item.birthday,
    notes: null,
    phone: null,
    email: null,
    external_contact_id: null,
    contact_source: null,
    gender: item.gender,
    created_at: item.createdAt,
  };
  const birthday = getBirthdayInfo(item.birthday, locale);
  return {
    person,
    tags: item.tags,
    memoriesCount: item.memoriesCount,
    nextDateLabel: birthday?.label ?? null,
    daysUntilNextDate: item.daysUntilBirthday,
    searchText: item.searchText,
  };
}

function buildRecommendation(
  viewModel: PeoplePageViewModel | null
): HappyRecommendation | null {
  const recommendation = viewModel?.recommendation;
  if (!recommendation) return null;
  const person = viewModel.people.find((item) => item.id === recommendation.personId);
  if (!person) return null;
  return {
    title: "",
    message: "",
    actionLabel: "",
    icon: "🎁",
    href: `/gift/start?personId=${encodeURIComponent(person.id)}`,
    translation: {
      type: "birthday",
      name: person.name,
      days: recommendation.daysUntil,
    },
  };
}

function PeopleList({
  loading,
  peopleCount,
  filteredPeople,
  query,
  appliedFilters,
  expanded,
  onExpandedChange,
  onClearFilters,
  onClearSearch,
  onPersonAction,
  t,
}: {
  loading: boolean;
  peopleCount: number;
  filteredPeople: PersonListItem[];
  query: string;
  appliedFilters: PeopleFilters;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onClearFilters: () => void;
  onClearSearch: () => void;
  onPersonAction: (person: PersonRow) => void;
  t: ReturnType<typeof useTranslations<"people">>;
}) {
  if (loading) {
    return <PeopleLoadingState label={t("states.loading")} />;
  }

  if (peopleCount === 0) {
    return <PeopleEmptyState />;
  }

  if (filteredPeople.length === 0) {
    return (
      <PeopleNoResults
        hasQuery={Boolean(query.trim())}
        onClearFilters={onClearFilters}
        onClearSearch={onClearSearch}
      />
    );
  }

  if (query.trim() || appliedFilters.sort !== "default") {
    return (
      <PeopleSection
        title={t("sections.results", { count: filteredPeople.length })}
        items={filteredPeople}
        onPersonAction={onPersonAction}
      />
    );
  }

  const nowPeople = filteredPeople.filter(
    (item) =>
      typeof item.daysUntilNextDate === "number" &&
      item.daysUntilNextDate <= 7
  );
  const nowIds = new Set(nowPeople.map((item) => item.person.id));

  const weekPeople = filteredPeople.filter(
    (item) =>
      !nowIds.has(item.person.id) &&
      ((typeof item.daysUntilNextDate === "number" &&
        item.daysUntilNextDate <= 14) ||
        item.memoriesCount === 0)
  );
  const weekIds = new Set(weekPeople.map((item) => item.person.id));

  const otherPeople = filteredPeople.filter(
    (item) => !nowIds.has(item.person.id) && !weekIds.has(item.person.id)
  );
  const shouldCollapse = peopleCount > COLLAPSE_THRESHOLD && !query.trim();
  const visibleOtherPeople =
    shouldCollapse && !expanded
      ? otherPeople.slice(0, COLLAPSED_VISIBLE_COUNT)
      : otherPeople;
  const hiddenCount = otherPeople.length - visibleOtherPeople.length;

  return (
    <div className="flex flex-col gap-2">
      <PeopleSection
        title={t("sections.now", { count: nowPeople.length })}
        items={nowPeople}
        onPersonAction={onPersonAction}
      />

      <PeopleSection
        title={t("sections.week", { count: weekPeople.length })}
        items={weekPeople}
        onPersonAction={onPersonAction}
      />

      <PeopleSection
        title={t("sections.others", { count: otherPeople.length })}
        caption={
          shouldCollapse && hiddenCount > 0
            ? t("sections.shown", { visible: visibleOtherPeople.length, total: otherPeople.length })
            : undefined
        }
        items={visibleOtherPeople}
        onPersonAction={onPersonAction}
      />

      {shouldCollapse && hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => onExpandedChange(true)}
          className={`${MobileUI.button} bg-white text-blue-600 shadow-[0_10px_26px_rgba(15,23,42,0.055)] ring-1 ring-slate-100`}
        >
          {t("sections.showOthers", { count: hiddenCount })}
        </button>
      )}

      {shouldCollapse && expanded && (
        <button
          type="button"
          onClick={() => onExpandedChange(false)}
          className={`${MobileUI.button} bg-blue-50 text-blue-600`}
        >
          {t("sections.collapse")}
        </button>
      )}
    </div>
  );
}

function PeopleSection({
  title,
  caption,
  items,
  onPersonAction,
}: {
  title: string;
  caption?: string;
  items: PersonListItem[];
  onPersonAction: (person: PersonRow) => void;
}) {
  if (items.length === 0) {
    return null;
  }

  return (
    <section className="people-section">
      <div className="mb-1 flex items-end justify-between gap-3 px-1">
        <h2 className="people-section__title text-[0.75rem] font-black uppercase tracking-wide text-slate-500">
          {title}
        </h2>
        {caption && (
          <p className="text-[0.65rem] font-bold text-slate-400">
            ▼ {caption}
          </p>
        )}
      </div>

      <ul className="people-section__grid grid gap-2.5">
        {items.map((item) => (
          <li key={item.person.id} id={`person-${item.person.id}`}>
            <Link
              href={`/people/${item.person.id}`}
              className="block"
              style={{ WebkitTouchCallout: "none" } as CSSProperties}
              onContextMenu={(event) => {
                event.preventDefault();
                onPersonAction(item.person);
              }}
            >
              <PersonCard
                person={item.person}
                variant="list"
                tags={item.tags}
                memoriesCount={item.memoriesCount}
                nextDateLabel={item.nextDateLabel}
                daysUntilNextDate={item.daysUntilNextDate}
              />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function PeopleAlphabetIndex({
  items,
  label,
}: {
  items: Array<{ letter: string; personId: string }>;
  label: string;
}) {
  if (items.length < 6) {
    return null;
  }

  return (
    <nav
      aria-label={label}
      className="fixed right-1 top-1/2 z-30 hidden -translate-y-1/2 flex-col rounded-full bg-white/75 px-1 py-1.5 shadow-[0_8px_24px_rgba(15,23,42,0.08)] ring-1 ring-slate-100 backdrop-blur min-[380px]:flex"
    >
      {items.map((item) => (
        <button
          key={item.letter}
          type="button"
          onClick={() => {
            document
              .getElementById(`person-${item.personId}`)
              ?.scrollIntoView({ behavior: "smooth", block: "center" });
          }}
          className="flex h-4 w-4 items-center justify-center rounded-full text-[0.58rem] font-black text-sky-600 transition hover:bg-sky-50"
        >
          {item.letter}
        </button>
      ))}
    </nav>
  );
}

export type EditablePerson = Pick<
  PersonRow,
  | "id"
  | "name"
  | "relationship"
  | "relation_label"
  | "relation_key"
  | "relation_category"
  | "birthday"
  | "birth_year"
  | "gender"
>;

export function PersonActionsSheet({
  person,
  onClose,
  onUpdated,
  onDeleted,
  initialMode = "actions",
}: {
  person: EditablePerson | null;
  onClose: () => void;
  onUpdated: (person: PersonRow) => void;
  onDeleted: (personId: string) => void;
  initialMode?: "actions" | "edit" | "delete";
}) {
  const formT = useTranslations("personForm");
  const peopleT = useTranslations("people");
  const [mode, setMode] = useState<"actions" | "edit" | "delete">("actions");
  const [name, setName] = useState("");
  const [relationship, setRelationship] = useState("");
  const [relationKey, setRelationKey] = useState<PersonRelationKey | null>(null);
  const [relationCategory, setRelationCategory] =
    useState<RelationCategory | null>(null);
  const [birthday, setBirthday] = useState("");
  const [birthYear, setBirthYear] = useState("");
  const [gender, setGender] = useState<PersonGender>("unspecified");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!person) return;

    const relationLabel = getPersonRelationLabel(person);

    // Reset the controlled editor whenever the selected person changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMode(initialMode);
    setName(person.name);
    setRelationship(relationLabel);
    setRelationKey(getPersonRelationKey(person));
    setRelationCategory(
      getRelationCategoryForKey(getPersonRelationKey(person)) ??
        person.relation_category
    );
    setBirthday(person.birthday ?? "");
    const birthdayYear = birthYearFromFullBirthday(person.birthday);
    setBirthYear(birthdayYear === null ? (person.birth_year ? String(person.birth_year) : "") : String(birthdayYear));
    setGender(person.gender ?? "unspecified");
    setSaving(false);
    setError(null);
  }, [initialMode, person]);

  if (!person) return null;

  function setBirthdayAndCanonicalYear(value: string) {
    setBirthday(value);
    const year = birthYearFromFullBirthday(value);
    setBirthYear(year === null ? "" : String(year));
  }

  async function handleSave() {
    if (!person) return;
    if (!name.trim()) {
      setError(formT("validation.nameRequired"));
      return;
    }

    setSaving(true);
    setError(null);

    try {
      const resolvedRelation = getRelationLabel(relationKey, gender, relationship);

      const updatedPerson = await updatePerson({
        personId: person.id,
        name: name.trim(),
        relationship: resolvedRelation || undefined,
        relationLabel: resolvedRelation || undefined,
        relationKey,
        relationCategory: getRelationCategoryForKey(relationKey) ?? relationCategory,
        birthday: birthday || undefined,
        birthYear: birthYear ? Number(birthYear) : undefined,
        gender,
      });

      onUpdated(updatedPerson);
    } catch (saveError) {
      logOperationalError("person-actions", "update-failed", saveError);
      setError(formT("states.saveError"));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!person) return;

    setSaving(true);
    setError(null);

    try {
      await deletePerson(person.id);
      onDeleted(person.id);
    } catch (deleteError) {
      logOperationalError("person-actions", "delete-failed", deleteError);
      setError(formT("states.deleteError"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50">
      <button
        type="button"
        aria-label={formT("delete.close")}
        className="absolute inset-0 bg-slate-950/25"
        onClick={onClose}
      />
      <section aria-label={mode === "edit" ? formT("accessibility.editForm") : undefined} className="absolute inset-x-0 bottom-0 mx-auto w-full max-w-[520px] rounded-t-[1.35rem] bg-white px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-3 shadow-[0_-18px_60px_rgba(15,23,42,0.22)]">
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-200" />
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="truncate text-lg font-black text-slate-950">
              {person.name}
            </h2>
            <p className="truncate text-xs font-semibold text-slate-500">
              {localizedPersonRelation(person, peopleT) || peopleT("filters.missingRelation")}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-slate-50 text-slate-500"
            aria-label={formT("relationship.close")}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {mode === "actions" && (
          <div className="grid gap-2">
            <button
              type="button"
              onClick={() => setMode("edit")}
              className="flex min-h-12 items-center gap-3 rounded-[0.95rem] bg-sky-50 px-3 text-left text-sm font-black text-sky-700"
            >
              <Pencil className="h-5 w-5" />
              {formT("title.edit")}
            </button>
            <button
              type="button"
              onClick={() => setMode("delete")}
              className="flex min-h-12 items-center gap-3 rounded-[0.95rem] bg-rose-50 px-3 text-left text-sm font-black text-rose-600"
            >
              <Trash2 className="h-5 w-5" />
              {formT("delete.action")}
            </button>
          </div>
        )}

        {mode === "edit" && (
          <div className="grid gap-3">
            <Field label={formT("fields.name")} htmlFor="edit-name">
              <input
                id="edit-name"
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                className={MobileUI.input}
              />
            </Field>
            <GenderSelectField
              localized
              value={gender}
              onChange={(value) => {
                setGender(value);

                if (relationKey && relationKey !== "other") {
                  setRelationship(getRelationLabel(relationKey, value));
                }
              }}
            />
            <RelationPickerField
              localized
              value={relationship}
              valueKey={relationKey}
              gender={gender}
              onChange={(value, category, key) => {
                setRelationship(value);
                setRelationCategory(category);
                setRelationKey(key);
              }}
            />
            <Field label={formT("fields.birthday")} htmlFor="edit-birthday">
              <input
                id="edit-birthday"
                type="date"
                value={birthday}
                onChange={(event) => setBirthdayAndCanonicalYear(event.target.value)}
                className={MobileUI.input}
              />
            </Field>
            <BirthdayAgeFields birthday={birthday} birthYear={birthYear} onBirthYearChange={setBirthYear} />
            {error && (
              <p className="rounded-[0.8rem] bg-rose-50 px-3 py-2 text-xs font-bold text-rose-600">
                {error}
              </p>
            )}
            <div className="grid grid-cols-[0.8fr_1.2fr] gap-2">
              <button
                type="button"
                onClick={() => setMode("actions")}
                className="min-h-11 rounded-[0.9rem] bg-slate-50 px-4 text-sm font-black text-slate-600"
              >
                {formT("actions.cancel")}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={handleSave}
                className="min-h-11 rounded-[0.9rem] bg-gradient-to-r from-sky-500 to-cyan-500 px-4 text-sm font-black text-white shadow-[0_10px_24px_rgba(14,165,233,0.24)] disabled:opacity-50"
              >
                {saving ? formT("states.saving") : formT("actions.update")}
              </button>
            </div>
          </div>
        )}

        {mode === "delete" && (
          <div>
            <p className="rounded-[0.9rem] bg-rose-50 px-3 py-3 text-sm font-bold leading-5 text-rose-700">
              {formT("delete.confirm")}
            </p>
            {error && (
              <p className="mt-2 rounded-[0.8rem] bg-rose-50 px-3 py-2 text-xs font-bold text-rose-600">
                {error}
              </p>
            )}
            <div className="mt-3 grid grid-cols-[0.8fr_1.2fr] gap-2">
              <button
                type="button"
                onClick={() => setMode("actions")}
                className="min-h-11 rounded-[0.9rem] bg-slate-50 px-4 text-sm font-black text-slate-600"
              >
                {formT("actions.cancel")}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={handleDelete}
                className="min-h-11 rounded-[0.9rem] bg-rose-600 px-4 text-sm font-black text-white disabled:opacity-50"
              >
                {formT(saving ? "states.deleting" : "delete.confirmAction")}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function localizedPersonRelation(
  person: EditablePerson,
  t: ReturnType<typeof useTranslations<"people">>,
) {
  const key = getPersonRelationKey(person);
  if (!key || key === "other") return getPersonRelationLabel(person);
  const variant = person.gender === "female" || person.gender === "male"
    ? person.gender
    : "neutral";
  return t(`relationships.${key}.${variant}`);
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={htmlFor} className="text-xs font-black text-slate-600">
        {label}
      </label>
      {children}
    </div>
  );
}

function PeopleLoadingState({ label }: { label: string }) {
  return (
    <section className="people-loading" role="status" aria-label={label}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: 4 }, (_, index) => (
        <div key={index} className="people-loading__row">
          <span className="people-loading__avatar" />
          <span className="people-loading__copy"><i /><i /></span>
        </div>
      ))}
    </section>
  );
}

function PeopleNoResults({
  hasQuery,
  onClearFilters,
  onClearSearch,
}: {
  hasQuery: boolean;
  onClearFilters: () => void;
  onClearSearch: () => void;
}) {
  const t = useTranslations("people");
  return (
    <section className={`${MobileUI.card} px-4 py-5 text-center`}>
      <h2 className="text-base font-black text-slate-950">
        {t("states.noResults")}
      </h2>
      <p className="mx-auto mt-1 max-w-xs text-xs font-semibold leading-5 text-slate-500">
        {t("states.noResultsBody")}
      </p>
      <div className="mt-4 grid gap-2">
        <button
          type="button"
          onClick={onClearFilters}
          className="min-h-10 rounded-[0.9rem] bg-sky-50 px-4 text-sm font-black text-sky-700"
        >
          {t("states.clearFilters")}
        </button>
        {hasQuery && (
          <button
            type="button"
            onClick={onClearSearch}
            className="min-h-10 rounded-[0.9rem] bg-white px-4 text-sm font-black text-slate-600 ring-1 ring-slate-100"
          >
            {t("search.clear")}
          </button>
        )}
      </div>
    </section>
  );
}

function PeopleEmptyState() {
  const t = useTranslations("people");
  return (
    <section className={`${MobileUI.card} px-5 py-8 text-center`}>
      <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-blue-50 text-3xl">
        💙
      </div>
      <h2 className="mt-4 text-xl font-black text-slate-950">
        {t("states.emptyTitle")}
      </h2>
      <p className="mx-auto mt-2 max-w-xs text-sm font-semibold leading-6 text-slate-500">
        {t("states.emptyBody")}
      </p>
      <div className="mt-5 flex justify-center">
        <AddPersonMenu />
      </div>
    </section>
  );
}

function getAlphabetItems(items: PersonListItem[]) {
  const firstPersonByLetter = new Map<string, string>();

  items
    .slice()
    .sort((a, b) => a.person.name.localeCompare(b.person.name, "pl"))
    .forEach((item) => {
      const letter = item.person.name.trim().charAt(0).toUpperCase();

      if (letter && !firstPersonByLetter.has(letter)) {
        firstPersonByLetter.set(letter, item.person.id);
      }
    });

  return Array.from(firstPersonByLetter.entries()).map(([letter, personId]) => ({
    letter,
    personId,
  }));
}

function getBirthdayInfo(date: string | null, locale: AppLocale) {
  const daysUntil = getDaysUntilBirthday(date);

  if (daysUntil === null || !date) {
    return null;
  }

  const birthday = parseLocalDate(date);

  return {
    daysUntil,
    label: new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "short",
    }).format(birthday),
  };
}

function parseLocalDate(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);

  if (!year || !month || !day) {
    return new Date(value);
  }

  return new Date(year, month - 1, day);
}
