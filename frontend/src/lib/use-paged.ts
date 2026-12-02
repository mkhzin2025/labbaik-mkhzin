import { useEffect, useState } from 'react';

/** One page of a paged store list; back to page 1 whenever `key` changes. */
export function usePaged<T>(load: (page: number) => Promise<T>, key: string) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => { setPage(1); }, [key]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);
    load(page)
      .then((result) => { if (!cancelled) setData(result); })
      .catch(() => { if (!cancelled) setError(true); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, page]);

  return { page, setPage, data, error, loading };
}
