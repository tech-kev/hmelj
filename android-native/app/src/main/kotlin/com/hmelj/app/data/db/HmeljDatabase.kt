package com.hmelj.app.data.db

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.sqlite.SQLiteConnection
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import kotlinx.coroutines.Dispatchers

@Database(
    version = 1,
    entities = [
        AccountEntity::class,
        AccountSyncEntity::class,
        FolderEntity::class,
        MailEntity::class,
        MailAddressEntity::class,
        MailBodyEntity::class,
        AttachmentEntity::class,
        OutboxEntity::class,
        OutboxTargetEntity::class,
        OverlayEntity::class,
        OverlayPlaceEntity::class,
        SnoozedEntity::class,
        DraftEntity::class,
        DraftAttachmentEntity::class,
        RecallEntity::class,
        ServerDocumentEntity::class,
    ],
)
abstract class HmeljDatabase : RoomDatabase() {
    abstract fun accounts(): AccountDao
    abstract fun folders(): FolderDao
    abstract fun mails(): MailDao
    abstract fun outbox(): OutboxDao
    abstract fun snoozed(): SnoozedDao
    abstract fun drafts(): DraftDao

    companion object {
        const val FILE = "mail.db"

        fun open(context: Context): HmeljDatabase =
            configure(Room.databaseBuilder(context, HmeljDatabase::class.java, FILE))

        fun inMemory(context: Context): HmeljDatabase =
            configure(Room.inMemoryDatabaseBuilder(context, HmeljDatabase::class.java))

        private fun configure(builder: Builder<HmeljDatabase>) = builder
            .setDriver(BundledSQLiteDriver())
            .setQueryCoroutineContext(Dispatchers.IO)
            .addCallback(object : Callback() {
                override fun onCreate(connection: SQLiteConnection) = SearchIndex.createTables(connection)
            })
            .build()
    }
}
