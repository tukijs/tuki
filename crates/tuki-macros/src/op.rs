use heck::ToLowerCamelCase;
use proc_macro2::TokenStream;
use quote::{format_ident, quote};
use syn::{FnArg, ItemFn, Type, Visibility};

/// Parameters that do not count toward a function's `length`: the call context,
/// the receiver, optional parameters, and rest parameters.
fn counts_toward_length(ty: &Type) -> bool {
    let Type::Path(path) = ty else {
        return true;
    };

    path.path.segments.last().is_none_or(|segment| {
        !matches!(
            segment.ident.to_string().as_str(),
            "Ctx" | "This" | "Opt" | "Rest" | "PermissionsContainer"
        )
    })
}

pub fn expand(mut func: ItemFn, attr: TokenStream) -> syn::Result<TokenStream> {
    let attribute = if attr.is_empty() {
        None
    } else {
        Some(syn::parse2::<syn::Meta>(attr)?)
    };
    let fast = matches!(&attribute, Some(syn::Meta::Path(path)) if path.is_ident("fast"));
    let core = crate::extension::core_path();
    let permission_checks = match attribute {
        None => Vec::new(),
        Some(syn::Meta::Path(path)) if path.is_ident("fast") => Vec::new(),
        Some(syn::Meta::List(list)) if list.path.is_ident("permissions") => {
            permission_checks(&func, &core, list.tokens)?
        }
        Some(other) => {
            return Err(syn::Error::new_spanned(
                other,
                "Expected #[op], #[op(fast)] or #[op(permissions(...))]",
            ));
        }
    };
    let name = func.sig.ident.clone();
    let vis = func.vis.clone();
    let export_name = name.to_string().to_lower_camel_case();
    let is_async = func.sig.asyncness.is_some();

    func.vis = Visibility::Inherited;

    if is_async && !func.sig.generics.params.is_empty() {
        return Err(syn::Error::new_spanned(
            &func.sig.generics,
            "Async ops must use owned, non-generic arguments",
        ));
    }

    let mut arguments = Vec::new();
    let mut length = 0i32;

    for (index, input) in func.sig.inputs.iter().enumerate() {
        let FnArg::Typed(argument) = input else {
            return Err(syn::Error::new_spanned(input, "Ops cannot take self"));
        };

        if counts_toward_length(&argument.ty) {
            length += 1;
        }

        arguments.push(format_ident!("__tuki_arg_{index}"));
    }

    let call = if is_async {
        quote! {
            let __tuki_promise = #core::ops::spawn(__tuki_ctx, #name(#(#arguments),*))?;

            ::core::result::Result::Ok(__tuki_promise.as_value())
        }
    } else {
        quote! {
            #core::values::IntoJsResult::into_js_result(
                #name(#(#arguments),*),
                __tuki_ctx,
            )
        }
    };

    let create = if fast {
        fast_create(&func, &arguments, &core)?
    } else {
        quote! {
            #core::values::Function::new(ctx, Self::NAME, Self::LENGTH, |__tuki_arguments| {
                let __tuki_ctx = __tuki_arguments.ctx();
                #(
                    let #arguments = #core::values::FromArg::from_arg(__tuki_arguments)?;
                )*
                #(#permission_checks)*
                #call
            })
        }
    };

    Ok(quote! {
        #[allow(non_camel_case_types)]
        #vis struct #name;

        impl #name {
            pub const NAME: &'static str = #export_name;
            pub const LENGTH: i32 = #length;

            /// Create the JavaScript function of this operation.
            pub fn create<'js>(
                ctx: #core::values::Ctx<'js>,
            ) -> #core::values::Result<#core::values::Function<'js>> {
                #func

                #create
            }
        }
    })
}

/// Preflight checks run after native argument conversion, before the op body or
/// async spawn. No permission attribute retains the existing op behavior.
fn permission_checks(
    func: &ItemFn,
    core: &TokenStream,
    tokens: TokenStream,
) -> syn::Result<Vec<TokenStream>> {
    use syn::{Expr, ExprPath, Pat, Token, parse::Parser, punctuated::Punctuated};
    let checks = Punctuated::<Expr, Token![,]>::parse_terminated.parse2(tokens)?;
    if checks.is_empty() {
        return Err(syn::Error::new_spanned(
            &func.sig,
            "Expected a permission name",
        ));
    }
    let mut out = Vec::new();
    let api = func.sig.ident.to_string().to_lower_camel_case();
    let resolve_arg = |expr: &Expr| -> syn::Result<syn::Ident> {
        let Expr::Path(ExprPath { path, .. }) = expr else {
            return Err(syn::Error::new_spanned(
                expr,
                "Expected an op argument name",
            ));
        };
        let ident = path
            .get_ident()
            .ok_or_else(|| syn::Error::new_spanned(expr, "Expected an op argument name"))?;
        func.sig
            .inputs
            .iter()
            .enumerate()
            .find_map(|(index, input)| {
                if let FnArg::Typed(arg) = input
                    && let Pat::Ident(pat) = arg.pat.as_ref()
                    && pat.ident == *ident
                {
                    Some(format_ident!("__tuki_arg_{index}"))
                } else {
                    None
                }
            })
            .ok_or_else(|| syn::Error::new_spanned(expr, "Unknown op argument"))
    };

    for check in checks {
        let (path, args) = match &check {
            Expr::Path(path) => (&path.path, Vec::new()),
            Expr::Call(call) => {
                let Expr::Path(path) = call.func.as_ref() else {
                    return Err(syn::Error::new_spanned(
                        &check,
                        "Expected a permission name",
                    ));
                };
                (
                    &path.path,
                    call.args
                        .iter()
                        .map(resolve_arg)
                        .collect::<syn::Result<Vec<_>>>()?,
                )
            }
            _ => {
                return Err(syn::Error::new_spanned(
                    &check,
                    "Expected a permission name",
                ));
            }
        };
        let name = path
            .get_ident()
            .ok_or_else(|| syn::Error::new_spanned(path, "Expected a permission name"))?;
        let kind = match name.to_string().as_str() {
            "read" => "Read",
            "write" => "Write",
            "net" => "Net",
            "env" => "Env",
            "run" => "Run",
            "sys" => "Sys",
            "ffi" => "Ffi",
            "addons" => "Addons",
            "worker" => "Worker",
            "import" => "Import",
            "inspector" => "Inspector",
            _ => return Err(syn::Error::new_spanned(name, "Unknown permission")),
        };
        let kind_ident = format_ident!("{kind}");
        let permission = quote!(#core::permissions::PermissionKind::#kind_ident);
        let code = match args.as_slice() {
            [] => quote!(#core::permissions::check_category(__tuki_ctx, #permission, #api)?;),
            [resource] if !matches!(kind, "Worker" | "Inspector") => {
                quote!(#core::permissions::check_resource(__tuki_ctx, #permission, ::core::convert::AsRef::<str>::as_ref(&#resource), #api)?;)
            }
            [host, port] if kind == "Net" => {
                quote!(#core::permissions::check_net(__tuki_ctx, ::core::convert::AsRef::<str>::as_ref(&#host), #port, #api)?;)
            }
            _ => {
                return Err(syn::Error::new_spanned(
                    &check,
                    "Invalid resource arguments for permission",
                ));
            }
        };
        out.push(code);
    }
    Ok(out)
}

fn primitive(ty: &Type) -> syn::Result<&'static str> {
    match ty {
        Type::Group(group) => return primitive(&group.elem),
        Type::Paren(parenthesized) => return primitive(&parenthesized.elem),
        _ => {}
    }

    if let Type::Tuple(tuple) = ty
        && tuple.elems.is_empty()
    {
        return Ok("()");
    }
    if let Type::Path(path) = ty
        && path.qself.is_none()
        && path.path.segments.len() == 1
    {
        return match path.path.segments[0].ident.to_string().as_str() {
            "f64" => Ok("f64"),
            "i32" => Ok("i32"),
            "u32" => Ok("u32"),
            "i64" => Ok("i64"),
            "u64" => Ok("u64"),
            "usize" => Ok("usize"),
            "bool" => Ok("bool"),
            _ => Err(syn::Error::new_spanned(
                ty,
                "Fast ops require primitive numbers, booleans or a void result",
            )),
        };
    }
    Err(syn::Error::new_spanned(
        ty,
        "Fast ops require primitive numbers, booleans or a void result",
    ))
}

fn fast_create(
    func: &ItemFn,
    arguments: &[syn::Ident],
    core: &TokenStream,
) -> syn::Result<TokenStream> {
    if func.sig.asyncness.is_some()
        || !func.sig.generics.params.is_empty()
        || !matches!(func.sig.safety, syn::Safety::Default)
        || func.sig.abi.is_some()
        || func.sig.variadic.is_some()
        || func.sig.inputs.len() > 4
    {
        return Err(syn::Error::new_spanned(
            &func.sig,
            "Fast ops must be synchronous, safe, non-generic Rust functions with at most four primitive arguments",
        ));
    }
    let name = &func.sig.ident;
    let mut types = Vec::new();
    let mut kinds = Vec::new();
    let mut read = Vec::new();

    for (index, input) in func.sig.inputs.iter().enumerate() {
        let FnArg::Typed(argument) = input else {
            return Err(syn::Error::new_spanned(input, "Ops cannot take self"));
        };
        let ty = &argument.ty;
        let primitive_name = primitive(ty)?;
        let kind = match primitive_name {
            "f64" => "F64",
            "i32" => "I32",
            "u32" => "U32",
            "i64" => "I64",
            "u64" | "usize" => "U64",
            "bool" => "Bool",
            _ => {
                return Err(syn::Error::new_spanned(
                    ty,
                    "Void is only supported as a result",
                ));
            }
        };
        let kind = format_ident!("{kind}");
        kinds.push(quote!(#core::values::fast::FastType::#kind));
        // Canonical types prevent a shadowing alias from changing the native ABI.
        let primitive_type = format_ident!("{primitive_name}");
        let native_type = quote!(::core::primitive::#primitive_type);
        types.push(native_type.clone());

        let variable = &arguments[index];
        let conversion = if primitive_name == "bool" {
            quote!(__tuki_arguments.boolean(#index)?)
        } else {
            // Rust casts match FromJs, including saturation, NaN and truncation.
            quote!(__tuki_arguments.number(#index)? as #native_type)
        };
        read.push(quote!(let #variable = #conversion;));
    }

    let result = match &func.sig.output {
        syn::ReturnType::Default => "()",
        syn::ReturnType::Type(_, ty) => primitive(ty)?,
    };
    let (result_ty, result_kind, output) = match result {
        "()" => (quote!(()), "Void", quote!(#name(#(#arguments),*))),
        "i32" => (
            quote!(::core::primitive::i32),
            "I32",
            quote!(#name(#(#arguments),*)),
        ),
        "bool" => (
            quote!(::core::primitive::bool),
            "Bool",
            quote!(#name(#(#arguments),*)),
        ),
        _ => (
            quote!(::core::primitive::f64),
            "F64",
            quote!(#name(#(#arguments),*) as ::core::primitive::f64),
        ),
    };
    let result_kind = format_ident!("{result_kind}");
    // x86-64 JIT code uses System V on every operating system. AArch64 uses C.
    Ok(quote! {
        #[cfg(target_arch = "x86_64")]
        extern "sysv64" fn __tuki_fast_entry(#(#arguments: #types),*) -> #result_ty {
            #output
        }
        #[cfg(not(target_arch = "x86_64"))]
        extern "C" fn __tuki_fast_entry(#(#arguments: #types),*) -> #result_ty {
            #output
        }

        struct __TukiFastOp;

        // SAFETY: The ABI entry and metadata are generated from the same checked
        // signature. #[op(fast)] requires a leaf body that cannot access the VM,
        // reenter JS, allocate GC cells or unwind.
        unsafe impl #core::values::fast::FastOp for __TukiFastOp {
            fn signature() -> #core::values::fast::FastSignature {
                #core::values::fast::FastSignature {
                    entry: __tuki_fast_entry as *const () as usize,
                    arguments: &[#(#kinds),*],
                    result: #core::values::fast::FastType::#result_kind,
                }
            }

            fn invoke_fast(
                __tuki_arguments: #core::values::fast::FastArguments<'_>,
            ) -> ::core::option::Option<#core::values::fast::FastValue> {
                #(#read)*
                ::core::option::Option::Some(#core::values::fast::FastValue::from(#output))
            }

            fn invoke_slow<'js>(
                __tuki_arguments: &mut #core::values::Arguments<'js>,
            ) -> #core::values::Result<#core::values::Value<'js>> {
                let __tuki_ctx = __tuki_arguments.ctx();
                #(
                    let #arguments = #core::values::FromArg::from_arg(__tuki_arguments)?;
                )*
                #core::values::IntoJsResult::into_js_result(#name(#(#arguments),*), __tuki_ctx)
            }
        }

        #core::values::Function::new_fast::<__TukiFastOp>(ctx, Self::NAME, Self::LENGTH)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unsupported_fast_signatures() {
        for source in [
            "async fn test(value: i32) -> i32 { value }",
            "fn test<T>(value: T) -> T { value }",
            "fn test(value: String) -> u32 { 0 }",
            "fn test(value: ()) {}",
            "fn test(value: &[u8]) -> u32 { 0 }",
            "fn test(value: Ctx<'_>) -> u32 { 0 }",
            "fn test(value: i32) -> Result<i32> { Ok(value) }",
            "fn test(a: i32, b: i32, c: i32, d: i32, e: i32) {}",
        ] {
            let function = syn::parse_str(source).unwrap();
            assert!(expand(function, quote!(fast)).is_err(), "{source}");
        }
    }

    #[test]
    fn rejects_unknown_attributes() {
        let function = syn::parse_str("fn test() {}").unwrap();
        assert!(expand(function, quote!(faster)).is_err());
    }
}
