// Pages temporarily taken out of the dashboard.
//
// Delete an id from this list to bring its page back — nothing else needs
// touching. The sidebar, the router, global search and the observation
// jump-links all read from here, and every page's code is still in place.
// 'funnel' hidden 9 Oct 2026 by request. Its data is ALSO frozen: the refresh
// no longer waits for or republishes the funnel block (see snap.py's
// UPDATE_FUNNEL and refresh-and-deploy.ps1 -WithFunnel), so the page keeps the
// last figures it had until a funnel update is asked for explicitly.
export const HIDDEN_PAGES = ['revenue', 'channels', 'products', 'funnel'];

export const isHidden = (id) => HIDDEN_PAGES.includes(id);
