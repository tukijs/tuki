import { defineGlobal } from 'tuki:core/bootstrap';
import { Blob, File, FileReader } from 'tuki:blob/interfaces';

defineGlobal('Blob', Blob);
defineGlobal('File', File);
defineGlobal('FileReader', FileReader);
