const SCRIPT = `try{var s=localStorage,d=document.documentElement.dataset;if(s.getItem('envvault:sidebar')==='collapsed')d.sidebar='collapsed';if(s.getItem('envvault:sidebar-projects')==='collapsed')d.sidebarProjects='collapsed'}catch(e){}`;

/**
 * Applies the stored sidebar state (see sidebar.ts) before the first paint. It
 * belongs in the root layout: a script only runs when the server sends it.
 */
export function SidebarScript() {
  return <script dangerouslySetInnerHTML={{ __html: SCRIPT }} />;
}
