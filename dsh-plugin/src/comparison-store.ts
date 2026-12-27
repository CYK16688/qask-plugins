import { ComparisonStore as SharedComparisonStore } from '../../workbench-core/src/comparison-store.js'
import { activeDshWorkbenchData } from './workbench-data.js'

export * from '../../workbench-core/src/comparison-store.js'

export class ComparisonStore extends SharedComparisonStore {
  constructor(directory?: string, { coordinateProcesses = false } = {}) {
    super(activeDshWorkbenchData(), { directory, coordinateProcesses })
  }
}
