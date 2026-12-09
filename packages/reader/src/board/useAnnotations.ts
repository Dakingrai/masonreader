/*
 * The paper's annotations (annotations.json) as React state for the board: highlights, notes,
 * questions and answers. Changes are saved a moment later, with the same conflict handling as the
 * page-by-page reader: on a conflict both versions are merged (newer copy of each annotation wins,
 * deletions made here are not brought back) and saved again.
 */
import { ConflictError, emptyDoc, mergeDocs, remove, upsert, type Annotation, type AnnotationDoc, type AnnotationStore } from '@paper-reader/core';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface AnnotationsApi {
  doc: AnnotationDoc;
  commit: (a: Annotation) => void;
  remove: (id: string) => void;
  /** The paper's title, as kept in annotations.json (meta.json has the real one; see renamePaper). */
  setTitle: (title: string) => void;
}

export function useAnnotations(store: AnnotationStore, slug: string, initial: AnnotationDoc | null, initialEtag: string | null, emit: (name: string, detail: unknown) => void): AnnotationsApi {
  const [doc, setDoc] = useState<AnnotationDoc>(initial ?? emptyDoc(slug));
  const docRef = useRef(doc);
  const etag = useRef(initialEtag);
  const deleted = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saving = useRef<Promise<void> | null>(null);

  const set = (d: AnnotationDoc) => {
    docRef.current = d;
    setDoc(d);
  };

  const save = useCallback(async (): Promise<void> => {
    timer.current = null;
    if (store.readonly) return;
    if (saving.current) {
      await saving.current;
      return save();
    }
    const run = async (attempt = 0): Promise<void> => {
      try {
        const res = await store.save(slug, docRef.current, etag.current);
        etag.current = res.etag;
        deleted.current.clear();
      } catch (err) {
        if (err instanceof ConflictError && attempt < 3) {
          const remote = await store.load(slug);
          set(mergeDocs(docRef.current, remote.doc, deleted.current));
          etag.current = remote.etag;
          return run(attempt + 1);
        }
        emit('error', { message: `Notes not saved: ${err instanceof Error ? err.message : err}` });
      }
    };
    saving.current = run();
    try {
      await saving.current;
    } finally {
      saving.current = null;
    }
  }, [emit, slug, store]);

  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), 400);
  }, [save]);

  useEffect(
    () => () => {
      if (timer.current) {
        clearTimeout(timer.current);
        void save();
      }
    },
    [save],
  );

  const commit = useCallback(
    (a: Annotation) => {
      deleted.current.delete(a.id); // brought back (undo)
      set(upsert(docRef.current, a));
      emit('annotation', { annotation: a });
      schedule();
    },
    [emit, schedule],
  );

  const removeOne = useCallback(
    (id: string) => {
      set(remove(docRef.current, id));
      deleted.current.add(id);
      schedule();
    },
    [schedule],
  );

  const setTitle = useCallback(
    (title: string) => {
      if (docRef.current.paper.title === title) return;
      set({ ...docRef.current, paper: { ...docRef.current.paper, title } });
      schedule();
    },
    [schedule],
  );

  return { doc, commit, remove: removeOne, setTitle };
}
