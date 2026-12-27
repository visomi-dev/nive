export const loadHome = () => import('../home').then((module) => module.Home);
export const loadHomeLayout = () =>
  import('../../layouts/authenticated-layout/authenticated-layout').then((module) => module.AuthenticatedLayout);
