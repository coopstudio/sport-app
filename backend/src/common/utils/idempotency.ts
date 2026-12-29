import { createHash } from 'crypto'
import { createReadStream } from 'fs'

/**
 * Защита от повторной отправки: запрос, пришедший дважды, не должен дважды записаться.
 *
 * Повторяет не только человек. Если соединение оборвалось раньше ответа, браузер отправляет
 * запрос ещё раз сам, даже POST, а страница об этом не узнаёт: для неё это одна удачная
 * отправка. Так 26.12.2026 из одного нажатия вышли подходы 488 и 489 с одним и тем же видео.
 */

/**
 * Отпечаток присланных файлов — таких, какими они пришли, до обработки. Повтор отдаёт те же
 * самые байты, а две разные съёмки одинаковых байтов не дают.
 */
export async function fingerprint(paths: string[]): Promise<string> {
  const hash = createHash('sha256')
  for (const path of paths) {
    for await (const chunk of createReadStream(path)) hash.update(chunk)
  }
  return hash.digest('hex')
}

/** Последняя работа по каждому ключу: следующая с тем же ключом встаёт за ней. */
const lastByKey = new Map<string, Promise<unknown>>()

/**
 * Выполняет работы с одинаковым ключом по очереди; работы с разными ключами друг друга не ждут.
 *
 * Повтор нередко приходит, пока первый запрос ещё обрабатывает видео, и сверять его пока не
 * с чем. Поэтому он ждёт, чем кончится первый: записался — повтор это увидит, сорвался —
 * повтор запишется сам.
 *
 * Очередь живёт в памяти: бэкенд работает одним процессом.
 */
export async function inTurn<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = lastByKey.get(key) ?? Promise.resolve()
  const current  = previous.then(task, task)
  lastByKey.set(key, current)
  try {
    return await current
  } finally {
    if (lastByKey.get(key) === current) lastByKey.delete(key)
  }
}
