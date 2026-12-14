// The blog list, hoisted to a React context so the `_shell` layout route keeps the index window
// warm across list↔post navigation so Back renders synchronously with restored scroll.

import { createContext, useContext } from "react";
import type { ReactNode } from "react";

import { useSqlQuery } from "../db/react.tsx";
import { featuredPostsQuery, postsQuery } from "./PostCard.queries.ts";

/** Subscribe to the newest-first posts list. Call ONCE, in the layout route, so it stays warm across
 *  list↔post navigation. */
export function usePostsListRoot(limit: number) {
  return useSqlQuery(postsQuery, { limit });
}

/** Keep the fixed three-post featured window alongside the main list. */
export function useFeaturedPostsRoot() {
  return useSqlQuery(featuredPostsQuery, {});
}

type PostsListRoot = ReturnType<typeof usePostsListRoot>;

/** The shell owns the growing window so it survives list↔post navigation alongside the subscription. */
export interface PostsListValue {
  posts: PostsListRoot[0];
  featuredPosts: PostsListRoot[0];
  status: PostsListRoot[1]["status"];
  featuredStatus: PostsListRoot[1]["status"];
  limit: number;
  hasMore: boolean;
  loadMore: () => void;
}

const PostsListContext = createContext<PostsListValue | null>(null);

export function PostsListProvider({ value, children }: { value: PostsListValue; children: ReactNode }) {
  return <PostsListContext.Provider value={value}>{children}</PostsListContext.Provider>;
}

/** Read the list window the `_shell` layout keeps warm. Throws outside that layout (a wiring bug). */
export function usePostsList(): PostsListValue {
  const value = useContext(PostsListContext);
  if (!value) throw new Error("usePostsList() must be used within the `_shell` blog layout route.");
  return value;
}
