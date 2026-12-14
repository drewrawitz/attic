import type { Prompt } from "./prompt.ts";
import type { Tool } from "./tool.ts";
import { addNote } from "./tools/add-note.ts";
import { deleteRecord } from "./tools/delete-record.ts";
import { due } from "./tools/due.ts";
import { gaps } from "./tools/gaps.ts";
import { getDiningHistory } from "./tools/get-dining-history.ts";
import { getDocumentLink } from "./tools/get-document-link.ts";
import { getRecord } from "./tools/get-record.ts";
import { getSchema } from "./tools/get-schema.ts";
import { getVehicle } from "./tools/get-vehicle.ts";
import { logDiningVisit } from "./tools/log-dining-visit.ts";
import { logVehicleService } from "./tools/log-vehicle-service.ts";
import { logWork } from "./tools/log-work.ts";
import { query } from "./tools/query.ts";
import { requestUploadLink } from "./tools/request-upload-link.ts";
import { saveItemCategory } from "./tools/save-item-category.ts";
import { saveDish } from "./tools/save-dish.ts";
import { saveFamilyMember } from "./tools/save-family-member.ts";
import { saveItem } from "./tools/save-item.ts";
import { savePropertyProject } from "./tools/save-property-project.ts";
import { saveProperty } from "./tools/save-property.ts";
import { saveProjectQuote } from "./tools/save-project-quote.ts";
import { saveRestaurant } from "./tools/save-restaurant.ts";
import { saveSpace } from "./tools/save-space.ts";
import { saveVendor } from "./tools/save-vendor.ts";
import { search } from "./tools/search.ts";
import { undo } from "./tools/undo.ts";
import { walkTheHouse, walkTheHousePrompt } from "./tools/walk-the-house.ts";

export {
  DAYS_A_FILE_IS_KEPT,
  DOCUMENT_PATH,
  documentToOpen,
  ENTRY_HEADER,
  FILE_TYPES,
  filesPastKeeping,
  MOST_FILE_BYTES,
  MOST_FILE_MEGABYTES,
  shownRequest,
  UPLOAD_LINK_RAN_OUT,
  UPLOAD_PATH,
  type ArrivedFile,
  type DocumentToOpen,
  type ListedFile,
} from "./document.ts";
export { receiveFile, type Arrival } from "./tools/request-upload-link.ts";
export { Currency } from "./money.ts";
export { checkSignature, LINK_RAN_OUT, SignedAddresses } from "./signed-address.ts";
export {
  callTool,
  ToolError,
  UNEXPECTED,
  type Tool,
  type ToolResult,
  type ToolServices,
} from "./tool.ts";
export { AtomicBatch, Ids } from "./write.ts";

/** Every tool Attic has. The server registers each one. */
export const tools: ReadonlyArray<Tool> = [
  getSchema,
  query,
  search,
  getRecord,
  getVehicle,
  getDiningHistory,
  due,
  gaps,
  walkTheHouse,
  saveProperty,
  saveSpace,
  saveVendor,
  saveItemCategory,
  saveItem,
  logWork,
  logVehicleService,
  savePropertyProject,
  saveProjectQuote,
  saveRestaurant,
  saveFamilyMember,
  saveDish,
  logDiningVisit,
  addNote,
  requestUploadLink,
  getDocumentLink,
  deleteRecord,
  undo,
];

/** Every prompt Attic has. The server registers each one. */
export const prompts: ReadonlyArray<Prompt> = [walkTheHousePrompt];
