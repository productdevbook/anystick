import type { Input } from "./profile.ts"

type Item = {
  reportSize: number
  reportCount: number
  logicalMinimum: number
  logicalMaximum: number
  usages?: number[]
  usageMinimum?: number
  usageMaximum?: number
  isConstant?: boolean
  isArray?: boolean
  hasNull?: boolean
}

export type HidReport = { reportId: number; items: Item[] }
export type Collection = {
  usagePage: number
  usage: number
  inputReports?: HidReport[]
  children?: Collection[]
}

export function joystick(collection: Collection) {
  return collection.usagePage === 1 && (collection.usage === 4 || collection.usage === 5)
}

export function describe(collections: Collection[]): HidReport[] {
  const reports = new Map<number, HidReport>()
  function visit(collection: Collection) {
    for (const { reportId, items } of collection.inputReports ?? []) {
      if (reports.has(reportId)) continue
      reports.set(reportId, {
        reportId,
        items: items.map((item) => ({
          reportSize: item.reportSize,
          reportCount: item.reportCount,
          logicalMinimum: item.logicalMinimum,
          logicalMaximum: item.logicalMaximum,
          usages: item.usages,
          usageMinimum: item.usageMinimum,
          usageMaximum: item.usageMaximum,
          isConstant: item.isConstant,
          isArray: item.isArray,
          hasNull: item.hasNull,
        })),
      })
    }
    collection.children?.forEach(visit)
  }
  collections.forEach(visit)
  return [...reports.values()]
}

function bits(data: DataView, offset: number, size: number, signed: boolean) {
  let value = 0
  for (let read = 0; read < size;) {
    const shift = offset % 8
    const width = Math.min(8 - shift, size - read)
    value += ((data.getUint8(offset >> 3) >> shift) & ((1 << width) - 1)) * 2 ** read
    offset += width
    read += width
  }
  return signed && value >= 2 ** (size - 1) ? value - 2 ** size : value
}

type Field = (data: DataView) => void

export function reader(reports: HidReport[], flight = false) {
  const axes: number[] = []
  const buttons: number[] = []
  const decoders = new Map<number, (data: DataView) => boolean>()
  for (const { reportId, items } of reports) {
    let offset = 0
    const fields: Field[] = []
    for (const item of items) {
      const { reportSize: size, reportCount: count, logicalMinimum: low } = item
      const high = low < 0 ? item.logicalMaximum : item.logicalMaximum >>> 0
      const start = offset
      offset += size * count
      if (item.isConstant || size < 1 || size > 32 || count > 4096) continue
      const usageAt = (i: number) =>
        item.usages?.length
          ? item.usages[Math.min(i, item.usages.length - 1)]
          : Math.min((item.usageMinimum ?? 0) + i, item.usageMaximum ?? 0)
      const value = (data: DataView, i: number) => bits(data, start + size * i, size, low < 0)
      if (item.isArray) {
        if (usageAt(0) >>> 16 !== 9) continue
        const base = buttons.length
        const length = item.usages?.length || (item.usageMaximum ?? 0) - (item.usageMinimum ?? 0) + 1
        if (length < 1 || length > 4096) continue
        buttons.push(...Array(length).fill(0))
        fields.push((data) => {
          buttons.fill(0, base, base + length)
          for (let i = 0; i < count; i++) {
            const index = value(data, i) - low
            if (index >= 0 && index < length && usageAt(index) & 0xffff) buttons[base + index] = 1
          }
        })
        continue
      }
      for (let i = 0; i < count; i++) {
        const usage = usageAt(i)
        const page = usage >>> 16
        const id = usage & 0xffff
        const scaled = (data: DataView) => Math.max(0, Math.min(1, (value(data, i) - low) / (high - low || 1)))
        const flightButton = flight && page === 2 && [0xb3, 0xb4, 0xb7, 0xbc, 0xbd, 0xbe, 0xc0, 0xc1, 0xc2].includes(id)
        if (flightButton || page === 9 || (page === 1 && id >= 0x90 && id <= 0x93)) {
          const index = buttons.push(0) - 1
          fields.push((data) => {
            buttons[index] = scaled(data)
          })
        } else if (usage === 0x10039) {
          const index = buttons.length
          buttons.push(0, 0, 0, 0)
          fields.push((data) => {
            const direction = value(data, i) - low
            const step = high - low === 3 ? direction * 2 : direction
            for (let j = 0; j < 4; j++) {
              const distance = Math.abs(j * 2 - step)
              buttons[index + j] = step >= 0 && step < 8 && (distance <= 1 || distance === 7) ? 1 : 0
            }
          })
        } else if (
          (page === 1 && ((id >= 0x30 && id <= 0x38) || (id >= 0x40 && id <= 0x46))) ||
          (page === 2 && id >= 0xb0 && id <= 0xd0)
        ) {
          const index = axes.push(0) - 1
          fields.push((data) => {
            axes[index] = scaled(data) * 2 - 1
          })
        }
      }
    }
    if (fields.length)
      decoders.set(reportId, (data) => {
        if (data.byteLength * 8 < offset) return false
        fields.forEach((read) => read(data))
        return true
      })
  }
  return (data: DataView, reportId: number): Input | null => {
    const decode = decoders.get(reportId)
    if (!decode?.(data)) return null
    return { axes: [...axes], buttons: [...buttons] }
  }
}
