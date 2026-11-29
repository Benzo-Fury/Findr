/**
 * One requested title. `GET` returns it with all of its downloads. `DELETE`
 * deletes it from Findr and from storage: running downloads are cancelled,
 * anyone playing it is stopped, every library file its downloads saved is
 * deleted with the folders that leaves empty, and every download is removed
 * with its history. When a file cannot be deleted the title is kept and the
 * answer is `library_delete_failed`, so deleting it again can finish.
 */

import { Download } from "../../lib/db/models/Download"
import { Title } from "../../lib/db/models/Title"
import { LibraryRemovalError, TitleRemover } from "../../lib/pipeline/TitleRemover"
import { factory } from "../../lib/routing/factory"
import { withQueue } from "../../lib/routing/queueErrors"

export default factory({
  GET: (c) => {
    const title = Title.find(c.req.param("id") ?? "")
    if (!title) return c.json({ error: "not_found" }, 404)

    const downloads = Download.forTitles([title.id]).get(title.id) ?? []
    return c.json(title.toSummary(downloads.map((download) => download.toSummary())))
  },

  DELETE: (c) =>
    withQueue(c, async () => {
      const title = Title.find(c.req.param("id") ?? "")
      if (!title) return c.json({ error: "not_found" }, 404)

      try {
        await TitleRemover.remove(title)
      } catch (error) {
        if (!(error instanceof LibraryRemovalError)) throw error
        console.warn(`[Library] ${error.message}`)
        return c.json({ error: "library_delete_failed" }, 500)
      }
      return c.body(null, 204)
    }),
})
