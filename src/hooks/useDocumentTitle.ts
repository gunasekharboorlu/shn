import { useEffect } from 'react';

export function useDocumentTitle(pageTitle: string) {
  useEffect(() => {
    document.title = pageTitle
      ? `${pageTitle} — CONTINUUM`
      : 'CONTINUUM — Your workspace. Every device. Exactly where you left off.';
  }, [pageTitle]);
}
