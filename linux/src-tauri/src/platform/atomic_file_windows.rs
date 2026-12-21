use std::{
    ffi::OsStr,
    fs::File,
    io,
    mem::{offset_of, size_of},
    os::windows::{
        ffi::OsStrExt,
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle},
    },
    path::Path,
    ptr,
};
use windows_sys::Wdk::{
    Foundation::OBJECT_ATTRIBUTES,
    Storage::FileSystem::{
        FileRenameInformation, NtCreateFile, NtSetInformationFile, FILE_CREATE,
        FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_IF,
        FILE_OPEN_REPARSE_POINT, FILE_RENAME_INFORMATION, FILE_SYNCHRONOUS_IO_NONALERT,
    },
};
use windows_sys::Win32::{
    Foundation::{
        LocalFree, RtlNtStatusToDosError, GENERIC_WRITE, INVALID_HANDLE_VALUE, NTSTATUS,
        OBJ_CASE_INSENSITIVE, UNICODE_STRING,
    },
    Security::{
        Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1},
        SetFileSecurityW, DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
        SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR,
    },
    Storage::FileSystem::{
        CreateFileW, FileDispositionInfo, GetFileInformationByHandle, SetFileInformationByHandle,
        BY_HANDLE_FILE_INFORMATION, CREATE_NEW, DELETE, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
        FILE_GENERIC_WRITE, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, SYNCHRONIZE,
    },
    System::IO::IO_STATUS_BLOCK,
};

use super::atomic_file::{validate_file_name, DirectoryIdentity};

const SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

pub(super) fn open_directory(path: &Path) -> io::Result<File> {
    std::fs::OpenOptions::new()
        .access_mode(FILE_GENERIC_READ)
        .share_mode(SHARE_ALL)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

pub(super) fn directory_identity(file: &File) -> io::Result<DirectoryIdentity> {
    let info = file_information(file)?;
    if info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
        != FILE_ATTRIBUTE_DIRECTORY
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "opened path is not a real directory",
        ));
    }
    Ok(DirectoryIdentity {
        device: u64::from(info.dwVolumeSerialNumber),
        inode: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    })
}

fn file_information(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle is live and the output points to a writable structure.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

fn entry_name(name: &OsStr) -> io::Result<Vec<u16>> {
    validate_file_name(name)?;
    let wide: Vec<u16> = name.encode_wide().collect();
    if wide.len() > 255
        || wide
            .iter()
            .any(|&unit| unit == 0 || unit == u16::from(b':'))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid Windows file name",
        ));
    }
    Ok(wide)
}

fn check_status(status: NTSTATUS) -> io::Result<()> {
    if status >= 0 {
        Ok(())
    } else {
        // SAFETY: conversion accepts any NTSTATUS value.
        Err(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(status) } as i32,
        ))
    }
}

fn open_relative(
    directory: &File,
    name: &OsStr,
    access: u32,
    disposition: u32,
    options: u32,
    descriptor: *const SECURITY_DESCRIPTOR,
) -> io::Result<File> {
    let mut wide = entry_name(name)?;
    let length = (wide.len() * size_of::<u16>()) as u16;
    let name = UNICODE_STRING {
        Length: length,
        MaximumLength: length,
        Buffer: wide.as_mut_ptr(),
    };
    let attrs = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: directory.as_raw_handle(),
        ObjectName: &name,
        Attributes: OBJ_CASE_INSENSITIVE,
        SecurityDescriptor: descriptor,
        SecurityQualityOfService: ptr::null(),
    };
    let mut result = ptr::null_mut();
    let mut io_status = IO_STATUS_BLOCK::default();
    // SAFETY: the relative name, parent handle and optional descriptor remain live for the call.
    check_status(unsafe {
        NtCreateFile(
            &mut result,
            access | SYNCHRONIZE,
            &attrs,
            &mut io_status,
            ptr::null(),
            FILE_ATTRIBUTE_NORMAL,
            SHARE_ALL,
            disposition,
            options | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
            ptr::null(),
            0,
        )
    })?;
    // SAFETY: successful NtCreateFile returns a newly owned handle.
    let file = unsafe { File::from_raw_handle(result) };
    if file_information(&file)?.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "reparse point is not allowed",
        ));
    }
    Ok(file)
}

pub(super) fn open_child(directory: &File, name: &OsStr) -> io::Result<File> {
    open_relative(
        directory,
        name,
        FILE_GENERIC_READ,
        FILE_OPEN,
        FILE_DIRECTORY_FILE,
        ptr::null(),
    )
}

pub(super) fn open_read(directory: &File, name: &OsStr) -> io::Result<Option<File>> {
    match open_relative(
        directory,
        name,
        FILE_GENERIC_READ,
        FILE_OPEN,
        FILE_NON_DIRECTORY_FILE,
        ptr::null(),
    ) {
        Ok(file) => Ok(Some(file)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn open_private_at(directory: &File, name: &OsStr, disposition: u32) -> io::Result<File> {
    let descriptor_text: Vec<u16> = "D:P(A;;FA;;;OW)(A;;FA;;;SY)"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut descriptor = ptr::null_mut();
    // SAFETY: the input is NUL-terminated; the descriptor is allocated by Windows.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            descriptor_text.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let result = open_relative(
        directory,
        name,
        FILE_GENERIC_READ | FILE_GENERIC_WRITE,
        disposition,
        FILE_NON_DIRECTORY_FILE,
        descriptor.cast(),
    );
    // SAFETY: conversion above allocated this descriptor with LocalAlloc.
    unsafe { LocalFree(descriptor) };
    let file = result?;
    if file_information(&file)?.nNumberOfLinks != 1 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "entry is not a private regular file",
        ));
    }
    Ok(file)
}

pub(super) fn open_lock(directory: &File, name: &OsStr) -> io::Result<File> {
    open_private_at(directory, name, FILE_OPEN_IF)
}

pub(super) fn create_temp(directory: &File, name: &OsStr) -> io::Result<File> {
    open_private_at(directory, name, FILE_CREATE)
}

fn open_for_delete(directory: &File, name: &OsStr) -> io::Result<File> {
    open_relative(
        directory,
        name,
        DELETE | FILE_READ_ATTRIBUTES,
        FILE_OPEN,
        FILE_NON_DIRECTORY_FILE,
        ptr::null(),
    )
}

pub(super) fn rename_no_replace(
    directory: &File,
    source: &OsStr,
    destination: &OsStr,
) -> io::Result<()> {
    let name = entry_name(destination)?;
    let file = open_for_delete(directory, source)?;
    let name_offset = offset_of!(FILE_RENAME_INFORMATION, FileName);
    let name_bytes = name.len() * size_of::<u16>();
    let size = (name_offset + name_bytes).max(size_of::<FILE_RENAME_INFORMATION>());
    let mut buffer = vec![0usize; size.div_ceil(size_of::<usize>())];
    let info = buffer.as_mut_ptr().cast::<FILE_RENAME_INFORMATION>();
    // SAFETY: the buffer is aligned, initialized, and includes space for the trailing name.
    unsafe {
        (*info).RootDirectory = directory.as_raw_handle();
        (*info).FileNameLength = name_bytes as u32;
        ptr::copy_nonoverlapping(
            name.as_ptr(),
            ptr::addr_of_mut!((*info).FileName).cast(),
            name.len(),
        );
        check_status(NtSetInformationFile(
            file.as_raw_handle(),
            &mut IO_STATUS_BLOCK::default(),
            info.cast(),
            size as u32,
            FileRenameInformation,
        ))
    }
}

pub(super) fn unlink_if_present(directory: &File, name: &OsStr) -> io::Result<()> {
    let file = match open_for_delete(directory, name) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: the owned handle and the disposition structure remain valid for the call.
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            ptr::addr_of!(info).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(super) fn open_private_temp(path: &Path) -> io::Result<File> {
    let wide = wide_path(path)?;
    let descriptor_text: Vec<u16> = "D:P(A;;FA;;;OW)(A;;FA;;;SY)"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut descriptor = ptr::null_mut();
    // SAFETY: input is NUL-terminated; Windows allocates `descriptor` on success.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            descriptor_text.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    // SAFETY: path and descriptor remain valid for the duration of CreateFileW.
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_WRITE,
            0,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            ptr::null_mut(),
        )
    };
    let create_error = if handle == INVALID_HANDLE_VALUE {
        Some(io::Error::last_os_error())
    } else {
        None
    };
    // SAFETY: the conversion API allocated this buffer with LocalAlloc.
    unsafe { LocalFree(descriptor) };
    if let Some(error) = create_error {
        return Err(error);
    }
    // SAFETY: `handle` is unique and ownership transfers to `File`.
    Ok(unsafe { File::from_raw_handle(handle) })
}

pub(super) fn set_private_directory_acl(path: &Path) -> io::Result<()> {
    let wide = wide_path(path)?;
    let descriptor_text: Vec<u16> = "D:P(A;OICI;FA;;;OW)(A;OICI;FA;;;SY)"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut descriptor = ptr::null_mut();
    // SAFETY: input is NUL-terminated; Windows allocates `descriptor` on success.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            descriptor_text.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: path and descriptor remain valid for the duration of the call.
    let applied = unsafe {
        SetFileSecurityW(
            wide.as_ptr(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor,
        )
    };
    let apply_error = if applied == 0 {
        Some(io::Error::last_os_error())
    } else {
        None
    };
    // SAFETY: the conversion API allocated this buffer with LocalAlloc.
    unsafe { LocalFree(descriptor) };
    match apply_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

pub(super) fn wide_path(path: &Path) -> io::Result<Vec<u16>> {
    let mut value: Vec<u16> = path.as_os_str().encode_wide().collect();
    if value.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Windows path contains NUL",
        ));
    }
    value.push(0);
    Ok(value)
}
