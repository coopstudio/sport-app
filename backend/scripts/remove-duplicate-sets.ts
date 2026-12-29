/**
 * Снимает подходы, которые одна отправка записала дважды.
 *
 * Зачем понадобился. До 29.12.2026 сервер не узнавал повторную отправку: связь обрывалась раньше
 * ответа, браузер сам отправлял запрос ещё раз, и из одного нажатия выходило два подхода с одним
 * и тем же видео — так появились 488 и 489. Новых таких пар сервер не заводит
 * (createMyWorkoutSet), а этот скрипт разбирает уже записанные.
 *
 * Что считает дублем: у подходов совпали человек, упражнение, день и результат, а файлы равны
 * байт в байт. Первый подход остаётся, остальные снимаются.
 *
 * Снимает так же, как администратор на сайте (adminDeleteWorkoutSet): запись остаётся с причиной,
 * и человек видит её в дневнике, файл стирается, награды закрытых недель пересчитываются, снятие
 * попадает в `audit_logs`. Пост в телеграм-группе правит работающий сайт: скрипт только ставит
 * событие в очередь. Пост старше 48 часов бот удалить не может — в нём сменится подпись, а убрать
 * его совсем надо руками.
 *
 *   npx tsx --env-file=.env scripts/remove-duplicate-sets.ts                # только показать
 *   npx tsx --env-file=.env scripts/remove-duplicate-sets.ts --apply 489    # снять подход 489
 *   npx tsx --env-file=.env scripts/remove-duplicate-sets.ts --apply        # снять все найденные
 */
import { PrismaClient } from '@prisma/client'
import type { WorkoutSet } from '@prisma/client'
import type { FastifyBaseLogger } from 'fastify'
import { fingerprint } from '../src/common/utils/idempotency.js'
import { queuePostRemoval, queuePostsRefresh } from '../src/services/telegram.service.js'
import { deleteVideo, videoFilePath } from '../src/services/video.service.js'
import { reconcileAwardsSince } from '../src/services/weeklyAwards.service.js'

const prisma = new PrismaClient()
const log = console as unknown as FastifyBaseLogger

/** Эту причину человек прочтёт в своём дневнике. */
const REASON = 'Это дубль: одно и то же видео записалось дважды. Первый подход на месте.'

const day = (s: WorkoutSet) => s.performedOn.toISOString().slice(0, 10)
const filesOf = (s: WorkoutSet) =>
  (s.photoUrls.length > 0 ? s.photoUrls : [s.videoUrl]).map((url) => url.split('/').pop()!)

/** Пары «дубль — первый подход с тем же видео». */
async function findDuplicates(): Promise<{ set: WorkoutSet; firstId: number }[]> {
  const sets = await prisma.workoutSet.findMany({
    where:   { deletedAt: null, videoDeletedAt: null, NOT: { videoUrl: '' } },
    orderBy: { id: 'asc' },
  })

  // Файлы читаем только там, где совпало всё остальное: целиком каталог — больше десяти гигабайт.
  const alike = new Map<string, WorkoutSet[]>()
  for (const s of sets) {
    const key = JSON.stringify([s.userId, s.exerciseId, day(s), s.repetitions, s.freeName, s.freeResult, s.videoDurationSec])
    alike.set(key, [...(alike.get(key) ?? []), s])
  }

  const duplicates: { set: WorkoutSet; firstId: number }[] = []
  for (const group of alike.values()) {
    if (group.length < 2) continue
    const firstByFile = new Map<string, number>()
    for (const set of group) {
      const file = await fingerprint(filesOf(set).map(videoFilePath)).catch(() => null)
      if (file === null) {
        console.log(`Подход ${set.id} пропущен: его файл не читается, сравнить нечего`)
        continue
      }
      const firstId = firstByFile.get(file)
      if (firstId === undefined) firstByFile.set(file, set.id)
      else duplicates.push({ set, firstId })
    }
  }
  return duplicates
}

async function remove(set: WorkoutSet, firstId: number): Promise<string> {
  const now = new Date()
  for (const fileName of filesOf(set)) await deleteVideo(fileName)
  await prisma.workoutSet.update({
    where: { id: set.id },
    data:  { deletedAt: now, deletedReason: REASON, videoDeletedAt: now },
  })
  await queuePostRemoval(prisma, log, set)
  await queuePostsRefresh(prisma, log, set)

  const awards = await reconcileAwardsSince(prisma, set.exerciseId, set.performedOn)
  await prisma.auditLog.create({
    data: {
      action:       'workout_set.remove',
      resourceType: 'workout_set',
      resourceId:   String(set.id),
      beforeJson: {
        userId:      set.userId,
        exerciseId:  set.exerciseId,
        performedOn: day(set),
        repetitions: set.repetitions,
        videoUrl:    set.videoUrl,
      },
      afterJson: { deletedAt: now.toISOString(), reason: REASON, duplicateOf: firstId, awards },
    },
  })
  return awards.length > 0 ? `снят, награды изменились: ${JSON.stringify(awards)}` : 'снят, награды прежние'
}

async function main() {
  const apply = process.argv.includes('--apply')
  const only  = process.argv.slice(2).filter((a) => /^\d+$/.test(a)).map(Number)

  const duplicates = await findDuplicates()
  console.log(`Дублей: ${duplicates.length}`)
  for (const { set, firstId } of duplicates) {
    const post = set.telegramMessageId ? `пост ${set.telegramMessageId}` : 'без поста'
    console.log(`  подход ${set.id} повторяет ${firstId} (участник ${set.userId}, ${day(set)}, ${post})`)
    if (apply && (only.length === 0 || only.includes(set.id))) console.log(`    ${await remove(set, firstId)}`)
  }

  if (!apply) console.log('\nСухой прогон. Для применения добавьте --apply')
  await prisma.$disconnect()
}

main().catch(async (err) => {
  console.error(err)
  await prisma.$disconnect()
  process.exit(1)
})
