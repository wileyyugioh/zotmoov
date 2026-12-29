var ZotMoov = class {
    constructor(id, version, rootURI, wildcard, sanitizer, zotmoov_debugger) {
        this.id = id;
        this.version = version;
        this.rootURI = rootURI;

        this.wildcard = wildcard;
        this.sanitizer = sanitizer;
        this.zotmoov_debugger = zotmoov_debugger;
    }

    async _getCopyPath(item, dst_path, arg_options = {})
    {
        const default_options = {
            into_subfolder: false,
            subdir_str: '',
            preferred_collection: null,
            undefined_str: 'undefined',
            custom_wc: {},
            rename_file: true,
            strip_diacritics: false,
            wc_max_authors: 1,
            wc_truncate_authors: 1,
            wc_etal: false,
            wc_delimitter: '\ ',

        };
        let options = {...default_options, ...arg_options};

        let file_path = item.getFilePath();
        if (!file_path) return '';

        let file_name = PathUtils.filename(file_path);
        if (options.rename_file && item.parentItem)
        {
            let file_ext = Zotero.File.getExtension(file_path).toLowerCase();
            if (file_ext) file_ext = '.' + file_ext;

            let renamed = await Zotero.ZotMoov.Zotlib.getRenamedFileBaseNameIfAllowedType(item.parentItem, file_path, item);
            if (renamed)
            {
                file_name = renamed + file_ext;
                if (options.strip_diacritics) file_name = Zotero.Utilities.removeDiacritics(file_name);
            }
        }

        let local_dst_path = dst_path;

        // Optionally add subdirectory folder here
        if (options.into_subfolder)
        {
            let custom_dir = this.wildcard.process_string(item, options.subdir_str, {
                preferred_collection: options.preferred_collection,
                undefined_str: options.undefined_str,
                custom_wc: options.custom_wc,
                wc_max_authors: options.wc_max_authors,
                wc_truncate_authors: options.wc_truncate_authors,
                wc_etal: options.wc_etal,
                wc_delimitter: options.wc_delimitter,
            });

            let sanitized_custom_dir = custom_dir.split('/').map((dir) => {
                let sanitized_dir = this.sanitizer.sanitize(dir, '_');
                if (options.strip_diacritics) sanitized_dir = Zotero.Utilities.removeDiacritics(sanitized_dir);

                return sanitized_dir;
            });

            local_dst_path = PathUtils.join(local_dst_path, ...sanitized_custom_dir);
        }

        let copy_path = PathUtils.join(local_dst_path, file_name);

        return copy_path;
    }

    async genUniqueFilepath(rest_of_path, file_ext, max_tries = 100)
    {
        let final_path = rest_of_path + file_ext;

        let i = 1;
        while(await IOUtils.exists(final_path))
        {
            if (i >= max_tries)
            {
                return '';
            }

            final_path = rest_of_path + ' ' + (i++) + file_ext;
        }

        return final_path;
    }

   async delete(items, home_path, arg_options = {})
    {
        const default_options = {
            prune_empty_dir: true,
            max_io: 1
        };

        let options = {...default_options, ...arg_options};

        if (home_path == '') return;
        let home_path_arr = PathUtils.split(home_path);

        let promises = [];
        for (let item of items)
        {
            if (!item.isFileAttachment()) continue;
            if (item.libraryID != Zotero.Libraries.userLibraryID) continue;

            // Check to see if file is a linked file
            if (item.attachmentLinkMode != Zotero.Attachments.LINK_MODE_LINKED_FILE) continue;

            // Check to see if duplicates exist
            if ((await Zotero.DB.queryAsync('SELECT 1 FROM itemAttachments WHERE PATH IS ? LIMIT 1', item.attachmentPath)).length) continue;

            let fp = item.getFilePath();
            if (!fp) continue;
            let fp_arr = PathUtils.split(fp);

            // Check to see if file is in home_path
            let ok = true;
            for (let [i, dir] of home_path_arr.entries())
            {
                if (dir == fp_arr[i]) continue;

                ok = false;
                break;
            }
            if (!ok) continue;

            promises.push(async () => {
                // It is, so delete the file
                let p = await IOUtils.remove(fp);

                // Delete empty directories recursively up to home directory
                if (options.prune_empty_dir)
                {
                    let path_arr = fp_arr.slice();
                    path_arr.pop();

                    while(path_arr.length > home_path_arr.length)
                    {
                        let path = PathUtils.join(...path_arr);
                        let children = await IOUtils.getChildren(path);

                        // Filter out .DS_Store and Thumbs.db
                        let filter_children = children.filter((c) => {
                            let filename = PathUtils.filename(c);
                            return !(['.DS_Store', 'Thumbs.db', 'desktop.ini'].includes(filename));
                        });

                        if (filter_children.length > 0) return;

                        // Delete the pesky files we don't care about
                        for (let child of children)
                        {
                            await IOUtils.remove(child);
                        }

                        // Remove the directory if it is empty
                        await IOUtils.remove(path);
                        path_arr.pop();
                    }
                }
            });
        }

        const it = promises.values();
        const workers = Array(options.max_io).fill(it).map(async (my_it) => {
            for (let p_gen of my_it)
            {
                try
                {
                    await p_gen();
                }
                catch(e)
                {
                    Zotero.logError(e);
                    continue;
                }
            }
        });

        await Promise.allSettled(workers);
    }

    async move(items, dst_path, arg_options = {})
    {
        const default_options = {
            ignore_linked: false,
            into_subfolder: false,
            subdir_str: '',
            allowed_file_ext: null,
            preferred_collection: null,
            rename_title: true,
            undefined_str: 'undefined',
            custom_wc: {},
            add_zotmoov_tag: true,
            tag_str: 'zotmoov',
            rename_file: true,
            max_io: 1,
            strip_diacritics: false,
            wc_max_authors: 1,
            wc_truncate_authors: 1,
            wc_etal: false,
            wc_delimitter: '\ ',
            return_failed: false,
        };

        let options = {...default_options, ...arg_options};

        // Convert to lowercase to ensure case insensitive
        if (Array.isArray(options.allowed_file_ext))
        {
            options.allowed_file_ext = options.allowed_file_ext.map(ext => ext.toLowerCase());
        }

        if (dst_path == '') return;

        const failed_items = new Set();
        let promises = [];
        for (let item of items)
        {
            if (!item.isFileAttachment()) continue;
            if (item.libraryID != Zotero.Libraries.userLibraryID) continue;

            if (options.ignore_linked)
            {
                if (item.attachmentLinkMode != Zotero.Attachments.LINK_MODE_IMPORTED_FILE &&
                    item.attachmentLinkMode != Zotero.Attachments.LINK_MODE_IMPORTED_URL) continue;
            }

            let file_path = item.getFilePath();
            if (!file_path) continue;

            // Test to see if file extension is allowed
            if (Array.isArray(options.allowed_file_ext))
            {
                const file_ext = Zotero.File.getExtension(file_path).toLowerCase();
                if (!options.allowed_file_ext.includes(file_ext)) continue;
            }

            let copy_path = '';
            try
            {
                copy_path = await this._getCopyPath(item, dst_path,
                {
                    into_subfolder: options.into_subfolder,
                    subdir_str: options.subdir_str,
                    preferred_collection: options.preferred_collection,
                    undefined_str: options.undefined_str,
                    custom_wc: options.custom_wc,
                    rename_file: options.rename_file,
                    strip_diacritics: options.strip_diacritics,
                    wc_max_authors: options.wc_max_authors,
                    wc_truncate_authors: options.wc_truncate_authors,
                    wc_etal: options.wc_etal,
                    wc_delimitter: options.wc_delimitter,
                });
            } catch (e) {
                failed_items.add(item);
                Zotero.logError(e);
                continue;
            }
            
            if (!copy_path) continue;

            let final_path = copy_path;
            let file_ext = Zotero.File.getExtension(file_path);
            if (file_ext) file_ext = '.' + file_ext;
            let rest_of_path = final_path.substring(0, final_path.length - file_ext.length);

            // Have to check since later adding an entry triggers the
            // handler again
            // This checks to see if the file extension up to the number is the same
            // And if so skip it
            if (file_path.substring(0, file_path.length - file_ext.length).replace(/ [0-9]+$/g, '') == rest_of_path) continue;

            final_path = await this.genUniqueFilepath(rest_of_path, file_ext);
            if (final_path == '')
            {
                Zotero.warn('ZotMoov: Reached attempt limit to create unique file ' + copy_path);
                continue;
            }

            // Shorten the filename if needed
            // Note that this creates a temp file
            try
            {
                const short_filename = Zotero.ZotMoov.Zotlib.createShortened(final_path, Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o644);
                final_path = PathUtils.join(PathUtils.parent(final_path), short_filename);
            } catch (e) {
                Zotero.logError(e);
                continue;
            }

            let clone = item.clone(null, { includeCollections: true });
            clone.attachmentLinkMode = Zotero.Attachments.LINK_MODE_LINKED_FILE;
            clone.attachmentPath = final_path;
            if (options.rename_title) clone.setField('title', PathUtils.filename(final_path));
            clone.dateAdded = item.dateAdded;

            if (options.add_zotmoov_tag) clone.addTag(options.tag_str);

            failed_items.add(item);
            promises.push(async () => {
                try
                {
                    await IOUtils.copy(file_path, final_path);

                    await Zotero.DB.executeTransaction(async () => {
                        let id = await clone.save();
                        await Zotero.Items.moveChildItems(item, clone);
                        await Zotero.ZotMoov.Zotlib.copyObjectSubjectRelations(item, clone);
                        await Zotero.Fulltext.transferItemIndex(item, clone).catch((e) => { Zotero.logError(e); });

                        // Update links in notes
                        let parent = item.parentItem;
                        if (parent)
                        {
                            let notes = Zotero.Items.get(parent.getNotes());
                            for (let note of notes)
                            {
                                Zotero.Notes.replaceItemKey(note, item.key, clone.key);
                                await note.save();
                            }
                        }

                        // Update timestamps
                        const file_info = await IOUtils.stat(file_path);
                        IOUtils.setModificationTime(final_path, file_info.lastModified);

                        await item.erase();
                        await IOUtils.remove(file_path); // Include this in case moving another linked file
                        failed_items.delete(item);
                    });

                    return clone;
                }
                catch(e)
                {
                    // In case of copy failure we need to remove the temp file generated by Zotero.File.createShortened or copied file
                    await IOUtils.remove(final_path);
                    throw e;
                }
            });
        }

        let results = [];
        const it = promises.values();
        const workers = Array(options.max_io).fill(it).map(async (my_it) => {
            for (let p_gen of my_it)
            {
                try
                {
                    results.push(await p_gen());
                }
                catch(e)
                {
                    Zotero.logError(e);
                    continue;
                }
            }
        });

        await Promise.allSettled(workers);

        if (options.return_failed)
        {
            return [results, [...failed_items]];
        }

        return results;
    }

    async copy(items, dst_path, arg_options = {})
    {
        const default_options = {
            into_subfolder: false,
            subdir_str: '',
            allow_group_libraries: false,
            allowed_file_ext: null,
            preferred_collection: null,
            undefined_str: 'undefined',
            custom_wc: {},
            rename_file: true,
            max_io: 1,
            strip_diacritics: false,
            copy_overwrite: false,
            wc_max_authors: 1,
            wc_truncate_authors: 1,
            wc_etal: false,
            wc_delimitter: '\ ',
            return_failed: false,
        };

        let options = {...default_options, ...arg_options};

        // Convert to lowercase to ensure case insensitive
        if (Array.isArray(options.allowed_file_ext))
        {
            options.allowed_file_ext = options.allowed_file_ext.map(ext => ext.toLowerCase());
        }

        if (dst_path == '') return;

        const failed_items = new Set();
        let promises = [];
        for (let item of items)
        {
            if (!item.isFileAttachment()) continue;
            if (!options.allow_group_libraries && item.libraryID != Zotero.Libraries.userLibraryID) continue;

            let file_path = item.getFilePath();
            if (!file_path) continue;

            // Test to see if file extension is allowed
            if (Array.isArray(options.allowed_file_ext))
            {
                const file_ext = Zotero.File.getExtension(file_path).toLowerCase();
                if (!options.allowed_file_ext.includes(file_ext)) continue;
            }

            let copy_path = '';
            try
            {
                copy_path = await this._getCopyPath(item, dst_path, {
                        into_subfolder: options.into_subfolder,
                        subdir_str: options.subdir_str,
                        preferred_collection: options.preferred_collection,
                        undefined_str: options.undefined_str,
                        custom_wc: options.custom_wc,
                        rename_file: options.rename_file,
                        strip_diacritics: options.strip_diacritics,
                        wc_max_authors: options.wc_max_authors,
                        wc_truncate_authors: options.wc_truncate_authors,
                        wc_etal: options.wc_etal,
                        wc_delimitter: options.wc_delimitter,
                });
            } catch (e) {
                failed_items.add(item);
                Zotero.logError(e);
                continue;
            }
            
            if (!copy_path) continue;

            let final_path = copy_path;
            let file_ext = Zotero.File.getExtension(file_path);
            if (file_ext) file_ext = '.' + file_ext;
            let rest_of_path = final_path.substring(0, final_path.length - file_ext.length);

            let step = 0;

            if (options.copy_overwrite)
            {
                if (item.parentItem) step = Math.max(0, item.parentItem.getAttachments().indexOf(item.id));

                if (step > 0)
                {
                    final_path = rest_of_path + ' ' + step + file_ext;
                } else {
                    final_path = rest_of_path + file_ext;
                }

            } else
            {
                final_path = await this.genUniqueFilepath(rest_of_path, file_ext);
            }

            if (final_path == '')
            {
                Zotero.warn('ZotMoov: Reached attempt limit to create unique file ' + copy_path);
                continue;
            }

            try
            {
                let short_filename = '';
                if (options.copy_overwrite)
                {
                    short_filename = Zotero.ZotMoov.Zotlib.createShortenedOverwrite(final_path, Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o644, step);
                } else
                {
                    short_filename = Zotero.ZotMoov.Zotlib.createShortened(final_path, Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o644);
                }

                final_path = PathUtils.join(PathUtils.parent(final_path), short_filename);
            } catch (e) {
                Zotero.logError(e);
                continue;
            }

            failed_items.add(item);
            promises.push(async () => {
                try
                {
                    await IOUtils.copy(file_path, final_path);
                    failed_items.delete(item);

                    return item
                }
                catch(e)
                {
                    await IOUtils.remove(final_path);
                    throw e;
                }
            });
        }

        let results = [];
        const it = promises.values();
        const workers = Array(options.max_io).fill(it).map(async (my_it) => {
            for (let p_gen of my_it)
            {
                try
                {
                    results.push(await p_gen());
                }
                catch(e)
                {
                    Zotero.logError(e);
                    continue;
                }
            }
        });

        await Promise.allSettled(workers);

        if (options.return_failed)
        {
            return [results, [...failed_items]];
        }

        return results;
    }

    _getSelectedItems()
    {
        let items = Zotero.getActiveZoteroPane().getSelectedItems();
        let att_ids = [];
        let atts = new Set();
        for (let item of items)
        {
            if (item.isAttachment())
            {
                atts.add(item);
                continue;
            }

            att_ids.push(...item.getAttachments());
        }

        let new_atts = Zotero.Items.get(att_ids);
        new_atts.forEach(att => atts.add(att));

        return atts
    }

    async moveSelectedItems()
    {
        let atts = this._getSelectedItems();
        if (!atts.size) return;

        let dst_path = Zotero.Prefs.get('extensions.zotmoov.dst_dir', true);

        let pref = this.getBasePrefs();
        pref.return_failed = true;

        let failed = [];
        if (Zotero.Prefs.get('extensions.zotmoov.file_behavior', true) == 'move')
        {
            [, failed] = await this.move(atts, dst_path, pref);
        } else
        {
            [, failed] = await this.copy(atts, dst_path, pref);
        }

        if (failed.length)
        {
            const filenames = failed.map((item) => item.getFilename());
            await this.showErrorMessage(filenames);
        }
    }

    async moveFrom(items, arg_options = {})
    {
        const default_options = {
            add_zotmoov_tag: true,
            tag_str: 'zotmoov',
            max_io: 1,
            return_failed: false,
        };

        let options = {...default_options, ...arg_options};

        let atts = Array.from(items).filter((a) => { return a.isLinkedFileAttachment(); });
        const failed_items = new Set(atts);

        let promises = atts.map((item) => {
            return async () => {
                let orig_key = item.key;
                let stored = await Zotero.Attachments.convertLinkedFileToStoredFile(item, { move: true });

                if (!stored) throw new Error ('Failed to convert linked file \'' + item.attachmentFilename + '\' to stored file');

                // Update links in notes
                let parent = stored.parentItem;
                if (parent)
                {
                    let notes = Zotero.Items.get(parent.getNotes());
                    for (let note of notes)
                    {
                        Zotero.Notes.replaceItemKey(note, orig_key, stored.key);
                        await note.saveTx();
                    }
                }

                if (!options.add_zotmoov_tag) return stored;

                if (stored.removeTag(options.tag_str)) await stored.saveTx();

                failed_items.delete(item)

                return stored;
            }
        });


        let results = [];
        const it = promises.values();
        const workers = Array(options.max_io).fill(it).map(async (my_it) => {
            for (let p_gen of my_it)
            {
                try
                {
                    results.push(await p_gen());
                }
                catch(e)
                {
                    Zotero.logError(e);
                    continue;
                }
            }
        });

        await Promise.allSettled(workers);

        if (options.return_failed)
        {
            return [results, [...failed_items]];
        }

        return results;
    }

    async moveFromDirectory()
    {
        let atts = this._getSelectedItems();
        if (!atts.size) return;

        let pref = this.getBasePrefs();
        pref.return_failed = true;

        let failed = [];
        [, failed] = await this.moveFrom(atts, pref);

        if (failed.length)
        {
            const filenames = failed.map((item) => item.getFilename());
            await this.showErrorMessage(filenames);
        }
    }

    async moveSelectedItemsCustomDir()
    {
        let atts = this._getSelectedItems();
        if (!atts.size) return;

        const { FilePicker } = ChromeUtils.importESModule('chrome://zotero/content/modules/filePicker.mjs');
        let fp = new FilePicker();

        let wm = Services.wm;
        let win = wm.getMostRecentWindow('navigator:browser');

        fp.init(win, Zotero.getString('dataDir.selectDir'), fp.modeGetFolder);
        fp.appendFilters(fp.filterAll);
        
        let rv = await fp.show();
        if (rv != fp.returnOK) return '';

        let pref = this.getBasePrefs();
        pref.into_subfolder = false;
        pref.return_failed = true;

        let failed = [];
        if(Zotero.Prefs.get('extensions.zotmoov.file_behavior', true) == 'move')
        {
            [, failed] = await this.move(atts, fp.file, pref);
        } else
        {
            [, failed] = await this.copy(atts, fp.file, pref);
        }

        if (failed.length)
        {
            const filenames = failed.map((item) => item.getFilename());
            await this.showErrorMessage(filenames);
        }
    }

    async showErrorMessage(fail_names, arg_options = {})
    {
        const default_options = {
            l10n_name: 'zotmoov.ftl',
            max_fail_names: 5,
            timeout: 10000,
        };

        let options = {...default_options, ...arg_options};

        const l10n = new Localization([options.l10n_name]);
        const [title] = await l10n.formatValues([
            { id: 'zotmoov-popup-fail-title', args: { 'failnum': fail_names.length } }
        ]);

        const progressWin = new Zotero.ProgressWindow({ closeOnClick: true });
        progressWin.changeHeadline(title);

        for (const name of fail_names.slice(0, options.max_fail_names))
        {
            progressWin.addDescription(name);
        }

        if (fail_names.length > options.max_fail_names)
        {
            progressWin.addDescription('...');
        }


        progressWin.show();
        progressWin.startCloseTimer(options.timeout);
    }

    getBasePrefs()
    {
        let allowed_file_ext = JSON.parse(Zotero.Prefs.get('extensions.zotmoov.allowed_fileext', true));
        // Pass null if empty
        allowed_file_ext = (allowed_file_ext.length) ? allowed_file_ext : null;

        let preferred_collection = (() => {
            let pane = Zotero.getActiveZoteroPane();

            if (pane.getSelectedCollections)
            {
                return (pane.getSelectedCollections().length ? pane.getSelectedCollections()[0].id : null);
            }

            return (pane.getSelectedCollection() ? pane.getSelectedCollection().id : null);
        })();

        return {
            ignore_linked: false,
            into_subfolder: Zotero.Prefs.get('extensions.zotmoov.enable_subdir_move', true),
            subdir_str: Zotero.Prefs.get('extensions.zotmoov.subdirectory_string', true),
            rename_title: Zotero.Prefs.get('extensions.zotmoov.rename_title', true),
            allowed_file_ext: allowed_file_ext,
            preferred_collection: preferred_collection,
            undefined_str: Zotero.Prefs.get('extensions.zotmoov.undefined_str', true),
            allow_group_libraries: Zotero.Prefs.get('extensions.zotmoov.copy_group_libraries', true),
            custom_wc: JSON.parse(Zotero.Prefs.get('extensions.zotmoov.cwc_commands', true)),
            add_zotmoov_tag: Zotero.Prefs.get('extensions.zotmoov.add_zotmoov_tag', true),
            tag_str: Zotero.Prefs.get('extensions.zotmoov.tag_str', true),
            rename_file: Zotero.Attachments.shouldAutoRenameFile() && !Zotero.Prefs.get('extensions.zotmoov.no_rename_file', true),
            max_io: Zotero.Prefs.get('extensions.zotmoov.max_io_concurrency', true),
            strip_diacritics: Zotero.Prefs.get('extensions.zotmoov.strip_diacritics', true),
            copy_overwrite: Zotero.Prefs.get('extensions.zotmoov.copy_overwrite', true),
            wc_max_authors: Zotero.Prefs.get('extensions.zotmoov.wildcard_max_authors', true),
            wc_truncate_authors: Zotero.Prefs.get('extensions.zotmoov.wildcard_truncate_authors', true),
            wc_etal: Zotero.Prefs.get('extensions.zotmoov.wildcard_etal', true),
            wc_delimitter: Zotero.Prefs.get('extensions.zotmoov.wildcard_author_delimitter', true),
        };
    }
}


