package com.hmelj.app.data.mail

import androidx.paging.PagingSource
import androidx.paging.PagingState
import com.hmelj.app.data.db.ListKey

/** Lädt die Liste ab einer Stelle statt ab einer Zeilennummer, siehe MailListQuery. */
class MailPagingSource(
    private val load: suspend (key: ListKey?, size: Int, newer: Boolean) -> List<MailRow>,
) : PagingSource<ListKey, MailRow>() {

    override suspend fun load(params: LoadParams<ListKey>): LoadResult<ListKey, MailRow> {
        val key = params.key
        val rows = when {
            params is LoadParams.Prepend -> load(params.key, params.loadSize, true)
            // Neu laden heißt: dieselbe Stelle wieder zeigen. Die Mail selbst gehört dazu,
            // deshalb beginnt das Stück eine Nummer darüber.
            params is LoadParams.Refresh && key != null -> load(ListKey(key.date, key.mailId + 1), params.loadSize, false)
                .ifEmpty { load(null, params.loadSize, false) }
            else -> load(key, params.loadSize, false)
        }
        val full = rows.size >= params.loadSize
        val atTop = params is LoadParams.Refresh && key == null
        return LoadResult.Page(
            data = rows,
            prevKey = rows.firstOrNull()?.key()?.takeIf { !atTop && (params !is LoadParams.Prepend || full) },
            nextKey = rows.lastOrNull()?.key()?.takeIf { params is LoadParams.Prepend || full },
        )
    }

    override fun getRefreshKey(state: PagingState<ListKey, MailRow>): ListKey? {
        val anchor = state.anchorPosition ?: return null
        // Ganz oben bleibt ganz oben: Neue Mails sollen dort sofort erscheinen.
        if (anchor < TOP_ROWS && state.pages.firstOrNull()?.prevKey == null) return null
        // Etwas über der Stelle beginnen, damit das neue Stück den Bildschirm ganz füllt.
        val first = (anchor - state.config.initialLoadSize / 2).coerceAtLeast(0)
        return state.closestItemToPosition(first)?.key()
    }

    private fun MailRow.key() = ListKey(date, id)

    private companion object {
        const val TOP_ROWS = 20
    }
}
