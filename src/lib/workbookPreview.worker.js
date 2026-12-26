import { readWorkbookPreview } from './workbookPreviewData.js'

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ preview: readWorkbookPreview(data) })
  } catch (error) {
    self.postMessage({ error: error.message })
  }
}
