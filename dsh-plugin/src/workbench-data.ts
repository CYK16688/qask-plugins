import { homedir } from 'node:os'
import { join } from 'node:path'
import { workbenchProfileData, currentWorkbenchDataScope } from '../../workbench-core/src/data-home.js'

export function dshWorkbenchData(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return workbenchProfileData(home)
}

/** Direct DSH entry points also retain the historical data location. */
export function activeDshWorkbenchData() {
  return currentWorkbenchDataScope() ?? dshWorkbenchData()
}
