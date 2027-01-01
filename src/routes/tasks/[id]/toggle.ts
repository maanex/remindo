import { defineCordoRoute } from "cordo/core"
import { toggleTask } from "../../../services/tasks"

// Used as a `run` step from the tasks list; the caller re-renders the list afterwards
export default defineCordoRoute(i => {
  const taskId = i.params.id
  if (taskId) {
    toggleTask(taskId, i.user.id)
  }
})
