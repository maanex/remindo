import { defineCordoRoute } from 'cordo/core'

export default defineCordoRoute((i) => {
  const page = Number.parseInt(String(i.params.page ?? '0'), 10)
  i.locals.set('page', Number.isFinite(page) && page >= 0 ? page : 0)
})
